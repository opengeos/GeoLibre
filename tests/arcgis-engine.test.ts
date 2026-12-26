import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import type { Map as MapLibreMap } from "maplibre-gl";
import {
  BLANK_BASEMAP,
  DEFAULT_LAYER_STYLE,
  useAppStore,
  type MapPreferences,
  type StoryChapterLocation,
} from "@geolibre/core";
import { loadGeometryBuffer } from "../packages/map/src/derived-geometry";
import {
  ARCGIS_WORLD_ELEVATION_URL,
  ArcgisEngine,
  arcgisSceneMode,
  bearingToRotation,
  geojsonToArcgisGeometry,
  rotationToBearing,
} from "../packages/map/src/arcgis-engine";
import type {
  ArcgisLayer,
  ArcgisMap,
  ArcgisMapView,
  ArcgisSceneSdk,
  ArcgisSdk,
} from "../packages/map/src/arcgis-sdk";
import { ARCGIS_ID_FIELD, zoomToScale } from "../packages/map/src/arcgis-layers";
import { geojsonLayer } from "./helpers/layer-fixtures";

// The engine never loads the SDK here: `arcgis-sdk.ts` only describes its
// shape, and the fake below records the constructor calls and property writes
// the engine makes. What is exercised is the engine's own bookkeeping — which
// native layers it builds, rebuilds and removes across syncLayers calls, how it
// orders them, how camera state maps between MapLibre and SDK conventions, and
// how a hit test resolves back to the app's feature identity.

/**
 * A story chapter location with no bearing or pitch. The engine leaves the
 * camera's orientation alone when they are absent, which is what these tests
 * rely on.
 */
const chapterAt = (center: [number, number], zoom: number): StoryChapterLocation => ({
  center,
  zoom,
});

interface FakeLayer extends ArcgisLayer {
  kind: string;
  props: Record<string, unknown>;
  destroyed: boolean;
}

function makeSdk() {
  const created: FakeLayer[] = [];
  const basemaps: { destroyed: boolean }[] = [];
  const widgets: {
    kind: string;
    props: Record<string, unknown>;
    destroyed: boolean;
    label?: string;
  }[] = [];
  const goTo: unknown[] = [];
  let watchers: (() => void)[] = [];
  const viewHandlers = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  const syncWatchers = new Set<() => void>();
  const layerClass = (kind: string) =>
    class {
      kind = kind;
      props: Record<string, unknown>;
      id = `${kind}-${created.length}`;
      title: string | null;
      type = kind;
      opacity: number;
      private visibility = true;
      get visible() {
        return this.visibility;
      }
      set visible(value: boolean) {
        this.visibility = value;
        for (const watch of syncWatchers) watch();
      }
      minScale: number;
      maxScale: number;
      renderer: unknown;
      loaded = true;
      loadStatus = "loaded" as const;
      loadError = null;
      fullExtent = null;
      destroyed = false;
      graphics = collection<unknown>();
      constructor(props: Record<string, unknown> = {}) {
        this.props = props;
        this.title = (props.title as string) ?? null;
        this.opacity = (props.opacity as number) ?? 1;
        this.visible = (props.visible as boolean) ?? true;
        this.minScale = (props.minScale as number) ?? 0;
        this.maxScale = (props.maxScale as number) ?? 0;
        this.renderer = props.renderer;
        if (Array.isArray(props.graphics)) this.graphics.addMany(props.graphics);
        created.push(this as unknown as FakeLayer);
      }
      load = () => Promise.resolve();
      when = () => Promise.resolve();
      destroy() {
        this.destroyed = true;
      }
    } as unknown as new (props?: Record<string, unknown>) => FakeLayer;
  const widgetClass = (kind: string) =>
    class {
      kind = kind;
      label: unknown;
      destroyed = false;
      viewModel = { reset: () => {} };
      constructor(public props: Record<string, unknown> = {}) {
        this.label = props.label;
        widgets.push(this as never);
      }
      destroy() {
        this.destroyed = true;
      }
    };
  function collection<T>() {
    const items: T[] = [];
    return {
      items,
      get length() {
        return items.length;
      },
      add: (item: T, index?: number) => {
        if (index === undefined) items.push(item);
        else items.splice(index, 0, item);
      },
      addMany: (more: T[]) => items.push(...more),
      remove: (item: T) => {
        const i = items.indexOf(item);
        if (i >= 0) items.splice(i, 1);
      },
      removeAll: () => items.splice(0),
      removeMany: (more: T[]) => more.forEach((m) => items.splice(items.indexOf(m), 1)),
      reorder: (item: T, index: number) => {
        const i = items.indexOf(item);
        if (i < 0) return;
        items.splice(i, 1);
        items.splice(index, 0, item);
      },
      indexOf: (item: T) => items.indexOf(item),
      includes: (item: T) => items.includes(item),
      toArray: () => [...items],
      forEach: (cb: (item: T, index: number) => void) => items.forEach(cb),
      at: (i: number) => items[i],
      getItemAt: (i: number) => items[i],
    };
  }
  const layers = collection<FakeLayer>();
  const map = {
    basemap: null as unknown,
    ground: { layers: collection<unknown>(), surfaceColor: null as unknown },
    layers,
    allLayers: layers,
    add: (layer: FakeLayer, index?: number) => layers.add(layer, index),
    remove: (layer: FakeLayer) => {
      layers.remove(layer);
      return layer;
    },
    destroy: () => {},
  };
  const uiAdds: { component: unknown; position: unknown; index?: number }[] = [];
  const view = {
    type: "2d" as "2d" | "3d",
    viewingMode: "global" as "global" | "local",
    camera: null as null | { heading: number; tilt: number; position: { z: number } },
    environment: {} as Record<string, unknown>,
    container: null as HTMLElement | null,
    map,
    center: { longitude: 10, latitude: 20 },
    zoom: 5,
    scale: 0,
    rotation: 0,
    extent: { xmin: -10, ymin: -5, xmax: 10, ymax: 5 },
    spatialReference: { wkid: 4326 },
    stationary: true,
    updating: false,
    ready: true,
    attributionVisible: false,
    attributionItems: [] as { text: string; score?: number }[],
    interacting: false,
    animation: null,
    width: 800,
    height: 600,
    ui: {
      components: ["attribution", "zoom"],
      add: (component: unknown, position: unknown) =>
        uiAdds.push(
          typeof position === "object" && position
            ? { component, ...(position as { position: string; index?: number }) }
            : { component, position },
        ),
      remove: (component: unknown) => {
        const i = uiAdds.findIndex((entry) => entry.component === component);
        if (i >= 0) uiAdds.splice(i, 1);
      },
      empty: () => {},
      find: () => null,
    },
    navigation: {
      browserTouchPanEnabled: true,
      mouseWheelZoomEnabled: true,
      momentumEnabled: true,
    },
    constraints: {} as Record<string, unknown>,
    background: null,
    popup: null,
    popupEnabled: false,
    destroyed: false,
    when: () => Promise.resolve(),
    goTo: (target: unknown, options: unknown) => {
      goTo.push({ target, options });
      const t = target as {
        center?: [number, number];
        zoom?: number;
        rotation?: number;
        heading?: number;
        tilt?: number;
      };
      if (t && typeof t === "object" && !("xmin" in t)) {
        if (t.center) [view.center.longitude, view.center.latitude] = t.center;
        if (t.zoom !== undefined) view.zoom = t.zoom;
        if (t.rotation !== undefined) view.rotation = t.rotation;
        if (view.camera && t.heading !== undefined) view.camera.heading = t.heading;
        if (view.camera && t.tilt !== undefined) view.camera.tilt = t.tilt;
      }
      return Promise.resolve();
    },
    toScreen: (p: { x?: number; longitude?: number; y?: number; latitude?: number }) => ({
      x: p.x ?? p.longitude ?? 0,
      y: p.y ?? p.latitude ?? 0,
    }),
    toMap: (p: {
      x: number;
      y: number;
    }): { longitude: number; latitude: number; x: number; y: number } | null => ({
      longitude: p.x,
      latitude: p.y,
      x: p.x,
      y: p.y,
    }),
    // As the SDK does, only graphics of the included layers are reported.
    hitTest: async (_point: unknown, options?: { include?: unknown[] }) => ({
      results: hitResults.filter(
        (result) =>
          !options?.include ||
          !(result as { graphic?: { layer?: unknown } }).graphic?.layer ||
          options.include.includes((result as { graphic: { layer: unknown } }).graphic.layer),
      ),
      screenPoint: { x: 0, y: 0 },
    }),
    takeScreenshot: async () => ({ dataUrl: "data:image/png;base64,", data: {} as ImageData }),
    on: (type: string, handler: (event: Record<string, unknown>) => void) => {
      const handlers = viewHandlers.get(type) ?? new Set();
      handlers.add(handler);
      viewHandlers.set(type, handlers);
      return { remove: () => handlers.delete(handler) };
    },
    destroy: () => {
      view.destroyed = true;
    },
  };
  let hitResults: unknown[] = [];
  const sdk = {
    config: {
      apiKey: null,
      assetsPath: "",
      request: { interceptors: [], trustedServers: [], useIdentity: true },
    },
    Map: class {},
    MapView: class {},
    Basemap: class {
      baseLayers = collection<FakeLayer>();
      referenceLayers = collection<FakeLayer>();
      destroyed = false;
      constructor(props: { baseLayers?: FakeLayer[] } = {}) {
        if (props.baseLayers) this.baseLayers.addMany(props.baseLayers);
        basemaps.push(this as never);
      }
      destroy() {
        this.destroyed = true;
      }
      static fromId() {
        return null;
      }
    },
    Graphic: class {
      constructor(public props: Record<string, unknown> = {}) {}
      get geometry() {
        return this.props.geometry;
      }
      set geometry(value: unknown) {
        this.props.geometry = value;
      }
      get attributes() {
        return (this.props.attributes as Record<string, unknown>) ?? {};
      }
      get layer() {
        return null;
      }
      get symbol() {
        return this.props.symbol;
      }
    },
    Point: class {
      constructor(public props: Record<string, unknown> = {}) {}
      get longitude() {
        return this.props.longitude;
      }
      get latitude() {
        return this.props.latitude;
      }
    },
    Extent: class {
      constructor(public props: Record<string, unknown> = {}) {
        Object.assign(this, props);
      }
    },
    layers: {
      GeoJSONLayer: layerClass("geojson"),
      GraphicsLayer: layerClass("graphics"),
      WebTileLayer: layerClass("web-tile"),
      BaseTileLayer: { createSubclass: () => layerClass("template-tile") },
      WMSLayer: layerClass("wms"),
      WMTSLayer: layerClass("wmts"),
      VectorTileLayer: layerClass("vector-tile"),
      FeatureLayer: layerClass("feature"),
      TileLayer: layerClass("tile"),
      MapImageLayer: layerClass("map-image"),
      ImageryLayer: layerClass("imagery"),
      ImageryTileLayer: layerClass("imagery-tile"),
      MediaLayer: layerClass("media"),
    },
    media: {
      ImageElement: class {},
      ExtentAndRotationGeoreference: class {},
      ControlPointsGeoreference: class {},
    },
    widgets: {
      Zoom: widgetClass("Zoom"),
      Compass: widgetClass("Compass"),
      Fullscreen: widgetClass("Fullscreen"),
      Locate: widgetClass("Locate"),
      LayerList: widgetClass("LayerList"),
      Expand: widgetClass("Expand"),
    },
    reactiveUtils: {
      watch: (get: () => unknown, cb: () => void, options?: { sync?: boolean }) => {
        let previous = get();
        const watch = options?.sync
          ? () => {
              const next = get();
              if (next === previous) return;
              previous = next;
              cb();
            }
          : cb;
        watchers.push(watch);
        if (options?.sync) syncWatchers.add(watch);
        return {
          remove: () => {
            watchers = watchers.filter((w) => w !== watch);
            syncWatchers.delete(watch);
          },
        };
      },
      when: (_get: unknown, cb: () => void) => {
        watchers.push(cb);
        return { remove: () => (watchers = watchers.filter((w) => w !== cb)) };
      },
      on: () => ({ remove: () => {} }),
    },
    webMercatorUtils: {
      webMercatorToGeographic: <T>(g: T) => g,
      geographicToWebMercator: <T>(g: T) => g,
      canProject: () => true,
    },
  };
  return {
    sdk: sdk as unknown as ArcgisSdk,
    map: map as unknown as ArcgisMap,
    view: view as unknown as ArcgisMapView,
    created,
    basemaps,
    widgets,
    goTo,
    uiAdds,
    layers,
    fireWatchers: () => watchers.forEach((w) => w()),
    fireViewEvent: (type: string, event: Record<string, unknown>) => {
      for (const handler of viewHandlers.get(type) ?? []) handler(event);
    },
    setHitResults: (results: unknown[]) => {
      hitResults = results;
    },
    rawView: view,
  };
}

function makeEngine(options?: ConstructorParameters<typeof ArcgisEngine>[3]) {
  const fake = makeSdk();
  const engine = new ArcgisEngine(fake.sdk, fake.map, fake.view, options);
  return { engine, ...fake };
}

/** The 3D modules, recording the elevation layers the engine builds. */
function makeSceneSdk() {
  const elevations: { props: Record<string, unknown>; destroyed: boolean; exaggerated: boolean }[] =
    [];
  const definitions: Record<string, unknown>[] = [];
  const elevationClass = (exaggerated: boolean) =>
    class {
      destroyed = false;
      exaggerated = exaggerated;
      constructor(public props: Record<string, unknown> = {}) {
        elevations.push(this);
      }
      destroy() {
        this.destroyed = true;
      }
    };
  const scene = {
    SceneView: class {},
    ElevationLayer: elevationClass(false),
    BaseElevationLayer: {
      createSubclass: (definition: Record<string, unknown>) => {
        definitions.push(definition);
        return elevationClass(true);
      },
    },
  };
  return { scene: scene as unknown as ArcgisSceneSdk, elevations, definitions };
}

/** An engine over a fake `SceneView` looking north-east at a 45 degree tilt. */
function makeSceneEngine(
  viewingMode: "global" | "local" = "global",
  options: ConstructorParameters<typeof ArcgisEngine>[3] = {},
) {
  const fake = makeSdk();
  const sceneSdk = makeSceneSdk();
  Object.assign(fake.rawView, {
    type: "3d",
    viewingMode,
    camera: { heading: 30, tilt: 45, position: { z: 1500 } },
    constraints: { tilt: { max: 80 } },
  });
  const engine = new ArcgisEngine(fake.sdk, fake.map, fake.view, {
    scene: sceneSdk.scene,
    ...options,
  });
  return { engine, ...fake, ...sceneSdk };
}

const PREFERENCES = {
  minZoom: 0,
  maxZoom: 24,
  maxPitch: 60,
  renderWorldCopies: true,
  restrictBounds: false,
  bounds: [-180, -85, 180, 85],
  projection: "globe",
  scaleUnit: "metric",
  terrainEnabled: false,
} as MapPreferences;

const SQUARE = geojsonLayer({
  geojson: {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: "sq",
        properties: { name: "Square" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      },
      {
        type: "Feature",
        properties: { name: "Dot" },
        geometry: { type: "Point", coordinates: [5, 5] },
      },
    ],
  },
});

describe("ArcgisEngine camera moves", () => {
  it("frames an extent at the zoom that fits it, without a zoom-14 cap", async () => {
    const { engine, goTo } = makeEngine();
    engine.fitBounds([-0.001, -0.001, 0.001, 0.001]);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(goTo.length, 1);
    assert.ok("xmin" in (goTo[0] as { target: object }).target);
  });
  it("applies maxZoom and pitch options in fitBounds", () => {
    const { engine, goTo } = makeSceneEngine();
    engine.fitBounds([-0.00001, -0.00001, 0.00001, 0.00001], {
      padding: 40,
      maxZoom: 18,
      pitch: 30,
    });
    const capped = (goTo.at(-1) as { target: { center?: number[]; zoom?: number; tilt?: number } })
      .target;
    assert.deepEqual(capped.center, [0, 0]);
    assert.equal(capped.zoom, 18);
    assert.equal(capped.tilt, 30);

    engine.fitBounds([-10, -10, 10, 10], { padding: 40, maxZoom: 20, pitch: 25 });
    const pitched = (goTo.at(-1) as { target: { target?: object; tilt?: number } }).target;
    assert.ok(pitched.target && "xmin" in pitched.target);
    assert.equal(pitched.tilt, 25);
  });
  it("flies to a point-sized extent at zoom 14 or closer", () => {
    const { engine, goTo, rawView } = makeEngine();
    engine.fitBounds([3, 4, 3, 4]);
    assert.deepEqual((goTo[0] as { target: unknown }).target, { center: [3, 4], zoom: 14 });
    rawView.zoom = 17;
    engine.fitBounds([3, 4, 3, 4]);
    assert.deepEqual((goTo[1] as { target: unknown }).target, { center: [3, 4], zoom: 17 });
  });
  it("fits a tile layer at its minimum render zoom when its extent is wider", () => {
    const { engine, goTo } = makeEngine();
    const tiles = {
      ...geojsonLayer({ id: "t", geojson: undefined }),
      type: "vector-tiles" as const,
      source: { type: "vector", minzoom: 15, bounds: [-10, -10, 10, 10] },
    };
    engine.fitLayer(tiles);
    assert.deepEqual((goTo.at(-1) as { target: unknown }).target, { center: [0, 0], zoom: 15 });
    // A small enough extent is framed as usual.
    engine.fitLayer({ ...tiles, source: { ...tiles.source, bounds: [0, 0, 0.001, 0.001] } });
    assert.ok("xmin" in (goTo.at(-1) as { target: object }).target);
  });
  it("turns a story chapter once, and not when a later chapter superseded it", async () => {
    const { engine, goTo } = makeEngine();
    engine.applyStoryChapterCamera(chapterAt([1, 2], 5), "flyTo", true);
    engine.applyStoryChapterCamera(chapterAt([3, 4], 6), "flyTo", false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(goTo.length, 2);
    engine.applyStoryChapterCamera(chapterAt([3, 4], 6), "flyTo", true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const turns = goTo.filter((call) => "rotation" in (call as { target: object }).target);
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0], {
      target: { rotation: -180 },
      options: { duration: 30000, easing: "linear" },
    });
  });
  it("reports arrival before rotating and allows a pause in that callback", async () => {
    const { engine, goTo } = makeEngine();
    let arrived = 0;
    engine.applyStoryChapterCamera(chapterAt([1, 2], 5), "flyTo", true, () => {
      arrived++;
      engine.stopStoryCamera();
    });
    assert.equal(arrived, 0);
    await Promise.resolve();
    assert.equal(arrived, 1);
    assert.equal(goTo.length, 1, "pause prevents the pending rotation");
    engine.destroy();
  });
  it("continues after camera failures but ignores aborted, stopped, and superseded failures", async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const scenario of ["failed", "aborted", "interrupted", "stopped", "superseded"] as const) {
      const { engine, rawView } = makeEngine();
      const error = new Error("Camera move failed");
      if (scenario === "aborted") error.name = "AbortError";
      if (scenario === "interrupted") error.name = "view:goto-interrupted";
      rawView.goTo = () => Promise.reject(error);
      let arrived = 0;
      engine.applyStoryChapterCamera(chapterAt([1, 2], 5), "flyTo", true, () => arrived++);
      if (scenario === "stopped") engine.stopStoryCamera();
      if (scenario === "superseded") engine.applyStoryChapterCamera(chapterAt([3, 4], 6), "flyTo");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(arrived, scenario === "failed" ? 1 : 0, scenario);
      engine.destroy();
    }
  });
  it("cancels a paused or superseded chapter's pending arrival and rotation", async () => {
    const { engine, goTo } = makeEngine();
    let arrived = 0;
    engine.restoreLayerStyles = () => assert.fail("pausing must not restore styles");
    engine.applyStoryChapterCamera(chapterAt([1, 2], 5), "flyTo", true, () => arrived++);
    engine.applyStoryChapterCamera(chapterAt([3, 4], 6), "flyTo", true, () => arrived++);
    engine.stopStoryCamera();
    await Promise.resolve();
    assert.equal(arrived, 0);
    assert.equal(goTo.length, 2);
    engine.destroy();
  });
  it("marks the settle that ends a story move as scripted", async () => {
    const { engine, fireWatchers, fireViewEvent } = makeEngine();
    const seen: (boolean | undefined)[] = [];
    engine.onCameraIdle((event) => seen.push(event?.storyCamera));
    fireWatchers();
    engine.applyStoryChapterCamera(chapterAt([1, 2], 5));
    fireWatchers();
    await Promise.resolve();
    fireWatchers();
    // A drag during a story move makes the next settle the user's.
    engine.applyStoryChapterCamera(chapterAt([3, 4], 6));
    fireViewEvent("drag", { x: 1, y: 1, action: "start" });
    fireWatchers();
    engine.destroy();
    assert.deepEqual(seen, [false, true, false, false]);
  });
  it("rotates and tilts on a Ctrl drag at MapLibre's rates, and leaves plain drags alone", () => {
    const { engine, goTo, fireViewEvent, rawView } = makeSceneEngine();
    let stopped = 0;
    const drag = (action: string, x: number, y: number, ctrlKey: boolean) =>
      fireViewEvent("drag", {
        action,
        x,
        y,
        button: 0,
        native: { ctrlKey },
        stopPropagation: () => stopped++,
      });
    drag("start", 100, 100, false);
    drag("update", 150, 50, false);
    drag("end", 150, 50, false);
    assert.equal(goTo.length, 0);
    assert.equal(stopped, 0);
    // The fake camera looks at heading 30, tilt 45: right 10px turns 8
    // degrees, up 20px tilts 10 degrees further.
    drag("start", 100, 100, true);
    drag("update", 110, 80, true);
    assert.deepEqual(goTo.at(-1), {
      target: { heading: 38, tilt: 55 },
      options: { animate: false },
    });
    // The next update builds on that target even when the camera has not
    // landed there yet (an unanimated goTo may still be pending).
    rawView.camera = { heading: 30, tilt: 45, position: { z: 1500 } };
    drag("update", 120, 60, true);
    assert.deepEqual((goTo.at(-1) as { target: unknown }).target, { heading: 46, tilt: 65 });
    // Movement made while navigation is suspended is discarded, so resuming
    // does not jump the camera by it.
    const resume = engine.suspendNavigation();
    drag("update", 170, 10, true);
    resume();
    const moves = goTo.length;
    drag("update", 180, 0, true);
    assert.equal(goTo.length, moves + 1);
    assert.deepEqual((goTo.at(-1) as { target: unknown }).target, { heading: 54, tilt: 70 });
    drag("end", 180, 0, true);
    // Every Ctrl-drag event is swallowed, the suspended one twice (the
    // suspension swallows drags too).
    assert.equal(stopped, 7);
  });
  it("does not steer the camera on a Ctrl drag while navigation is suspended", () => {
    const { engine, goTo, fireViewEvent } = makeSceneEngine();
    const drag = (action: string, x: number, y: number) =>
      fireViewEvent("drag", {
        action,
        x,
        y,
        button: 0,
        native: { ctrlKey: true },
        stopPropagation: () => {},
      });
    const resume = engine.suspendNavigation();
    drag("start", 100, 100);
    drag("update", 110, 80);
    drag("end", 110, 80);
    assert.equal(goTo.length, 0);
    resume();
    resume();
    drag("start", 100, 100);
    drag("update", 110, 80);
    assert.equal(goTo.length, 1);
  });
  it("resets both heading and pitch from the compass, as MapLibre's does", () => {
    const { goTo, widgets } = makeSceneEngine();
    const compass = widgets.find((w) => w.kind === "Compass") as unknown as {
      viewModel: { reset(): void };
    };
    compass.viewModel.reset();
    assert.deepEqual((goTo.at(-1) as { target: unknown }).target, { heading: 0, tilt: 0 });
  });
  it("reads and steps the zoom of a view with no tiling scheme through its scale", () => {
    const { engine, goTo, rawView } = makeEngine();
    rawView.zoom = -1;
    rawView.scale = zoomToScale(3);
    assert.ok(Math.abs(engine.readView().zoom - 3) < 1e-9);
    // A view with no scale yet reads as zoom 0, never a non-finite level.
    rawView.scale = 0;
    assert.equal(engine.readView().zoom, 0);
    rawView.scale = zoomToScale(3);
    engine.zoomIn();
    const target = (goTo[0] as { target: { scale: number } }).target;
    assert.ok(Math.abs(target.scale - zoomToScale(4)) < 1e-6);
  });
});

describe("ArcgisEngine camera conventions", () => {
  it("publishes geographic map clicks and removes the listener on cleanup", () => {
    const { engine, fireViewEvent, rawView } = makeEngine();
    // Screen and geographic coordinates differ, so forwarding event.x/y fails.
    rawView.toMap = (p: { x: number; y: number }) => ({
      longitude: p.x / 10,
      latitude: p.y / 10,
      x: p.x,
      y: p.y,
    });
    const clicks: [number, number][] = [];
    const unsubscribe = engine.onMapClick((lngLat) => clicks.push(lngLat));

    fireViewEvent("click", { x: -765, y: 392.5 });
    assert.deepEqual(clicks, [[-76.5, 39.25]]);

    unsubscribe();
    fireViewEvent("click", { x: 10, y: 20 });
    assert.deepEqual(clicks, [[-76.5, 39.25]]);
  });

  it("maps MapLibre bearings to SDK rotations and back", () => {
    assert.equal(bearingToRotation(0), 0);
    assert.equal(bearingToRotation(90), 270);
    assert.equal(rotationToBearing(270), 90);
    assert.equal(rotationToBearing(bearingToRotation(-45)), 315);
  });
  it("reads the view in the store's shape and writes it back through goTo", () => {
    const { engine, goTo, rawView } = makeEngine();
    rawView.rotation = 270;
    const view = engine.readView();
    assert.deepEqual([view.center, view.zoom, view.bearing, view.pitch], [[10, 20], 5, 90, 0]);
    engine.applyView({ center: [1, 2], zoom: 7, bearing: 45, pitch: 30 });
    assert.equal(goTo.length, 1);
    const call = goTo[0] as {
      target: { center: [number, number]; zoom: number; rotation: number };
      options: { animate: boolean };
    };
    assert.deepEqual(call.target, { center: [1, 2], zoom: 7, rotation: 315 });
    assert.equal(call.options.animate, false);
    // An identical view is not re-applied.
    engine.applyView({ center: [1, 2], zoom: 7, bearing: 45, pitch: 0 });
    assert.equal(goTo.length, 1);
  });
  it("returns no coordinate for a screen point that has no map location", () => {
    const { engine, rawView } = makeSceneEngine();
    rawView.toMap = () => null;
    assert.equal(engine.getRenderSurface()?.unproject([10, 20]), null);
  });
  it("clamps saved views against the project preferences before the jump", () => {
    const { engine, goTo } = makeEngine();
    engine.applyMapPreferences({
      minZoom: 3,
      maxZoom: 10,
      maxPitch: 60,
      renderWorldCopies: false,
      restrictBounds: false,
      bounds: [-180, -85, 180, 85],
      projection: "mercator",
      scaleUnit: "imperial",
    } as MapPreferences);
    engine.applyView({ center: [200, 90], zoom: 15, bearing: 0, pitch: 0 });
    const call = goTo.at(-1) as { target: { center: [number, number]; zoom: number } };
    assert.deepEqual(call.target.center, [180, 85]);
    assert.equal(call.target.zoom, 10);
  });
  it("keeps a flat view inside restricted bounds and the zoom range", async () => {
    const { engine, rawView, goTo, fireViewEvent } = makeEngine();
    await engine.settleView(engine.readView());
    Object.assign(rawView, { zoom: 7, center: { longitude: 10, latitude: 20 } });
    goTo.length = 0;
    // 10 degrees by 10 degrees must fill the 800 x 600 view: zoom out no
    // further than the level at which the box's height spans 600 pixels.
    engine.applyMapPreferences({ ...PREFERENCES, restrictBounds: true, bounds: [0, 0, 10, 10] });
    // No SDK lateral or zoom limit (with continuous zoom the SDK refuses the
    // wheel steps that would cross one): the settled view eases back inside.
    assert.equal(rawView.constraints.geometry, null);
    assert.equal(rawView.constraints.minZoom, -1);
    assert.equal(rawView.constraints.maxScale, 0);
    const call = goTo.at(-1) as { target: { center: [number, number] } };
    assert.deepEqual(call.target.center, [10, 10]);
    // At the minimum, a wheel step out is dropped; one in is not.
    rawView.zoom = 6.5;
    const wheel = (deltaY: number) => {
      let stopped = false;
      fireViewEvent("mouse-wheel", { deltaY, stopPropagation: () => (stopped = true) });
      return stopped;
    };
    assert.equal(wheel(100), false);
    goTo.length = 0;
    rawView.zoom = 3;
    engine.applyMapPreferences({ ...PREFERENCES, restrictBounds: true, bounds: [0, 0, 10, 10] });
    const minZoom = (goTo.at(-1) as { target: { zoom: number } }).target.zoom;
    assert.ok(minZoom > 5 && minZoom < 6, String(minZoom));
    rawView.zoom = minZoom;
    assert.equal(wheel(100), true);
    assert.equal(wheel(-100), false);
    // And at the maximum, a step in is dropped.
    engine.applyMapPreferences({ ...PREFERENCES, maxZoom: 12 });
    rawView.zoom = 12;
    assert.equal(wheel(-100), true);
    assert.equal(wheel(100), false);
  });
  it("holds a scene inside the zoom range and bounds once it settles", async () => {
    const { engine, rawView, goTo, fireWatchers } = makeSceneEngine();
    await engine.settleView(engine.readView());
    Object.assign(rawView, { zoom: 2, center: { longitude: 30, latitude: 40 } });
    goTo.length = 0;
    engine.applyMapPreferences({
      ...PREFERENCES,
      minZoom: 4,
      maxZoom: 12,
      restrictBounds: true,
      bounds: [-10, -10, 10, 10],
    });
    // On a globe the zoom range is also an altitude range, lower zoom higher.
    const altitude = (rawView.constraints as { altitude: { min: number; max: number } }).altitude;
    assert.ok(altitude.max > altitude.min && altitude.min > 0);
    const call = goTo.at(-1) as { target: { center: [number, number]; zoom: number } };
    assert.deepEqual(call.target.center, [10, 10]);
    // Zoom 4, raised until the 20 degree box fills the view.
    assert.ok(call.target.zoom > 4.5 && call.target.zoom < 5, String(call.target.zoom));
    // Inside the range and bounds, nothing moves, nor does a centre a hair
    // past the edge the correction moved it to.
    Object.assign(rawView, { zoom: 6, center: { longitude: 10.0000001, latitude: 2 } });
    goTo.length = 0;
    fireWatchers();
    assert.equal(goTo.length, 0);
  });
  it("reapplies the bounds' minimum zoom once the view has its size", async () => {
    const { engine, rawView, goTo, fireWatchers } = makeEngine();
    await engine.settleView(engine.readView());
    Object.assign(rawView, { width: 0, height: 0, zoom: 3, center: { longitude: 5, latitude: 5 } });
    goTo.length = 0;
    engine.applyMapPreferences({ ...PREFERENCES, restrictBounds: true, bounds: [0, 0, 10, 10] });
    // Unsized, the bounds cannot raise the minimum.
    assert.equal(goTo.length, 0);
    Object.assign(rawView, { width: 800, height: 600 });
    fireWatchers();
    assert.ok((goTo.at(-1) as { target: { zoom: number } }).target.zoom > 5);
  });
  it("does not correct the default camera before the stored one is placed", async () => {
    const { engine, rawView, goTo } = makeEngine();
    Object.assign(rawView, { zoom: 2, center: { longitude: 30, latitude: 40 } });
    goTo.length = 0;
    engine.applyMapPreferences({
      ...PREFERENCES,
      minZoom: 4,
      restrictBounds: true,
      bounds: [0, 0, 10, 10],
    });
    // The default camera is outside the limits, but settleView owns the move.
    assert.equal(goTo.length, 0);
    await engine.settleView({ center: [5, 5], zoom: 7, bearing: 0, pitch: 0 });
    assert.deepEqual((goTo[0] as { target: { center: [number, number] } }).target.center, [5, 5]);
  });
  it("resolves whenDrawn on a settled draw, on its timeout, or when the view goes", async () => {
    const shim = !globalThis.requestAnimationFrame;
    if (shim)
      Object.assign(globalThis, {
        requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
        cancelAnimationFrame: (id: number) => clearTimeout(id),
      });
    const frames = () => new Promise((resolve) => setTimeout(resolve, 5));
    // Timers run late on a loaded runner: poll rather than assume a delay.
    const until = async (check: () => boolean, poke = () => {}) => {
      for (let i = 0; i < 200 && !check(); i++) {
        poke();
        await frames();
      }
      return check();
    };
    try {
      const { engine, fireWatchers } = makeEngine();
      // The view reports drawn (two frames later the watcher is registered).
      let drawn = false;
      void engine.whenDrawn(60_000).then(() => (drawn = true));
      assert.equal(
        await until(
          () => drawn,
          () => fireWatchers(),
        ),
        true,
      );
      // Nothing reports: the timeout is the ceiling.
      const started = Date.now();
      await engine.whenDrawn(30);
      assert.ok(Date.now() - started >= 25);
      // The view is destroyed before the frames run: resolve, don't wait.
      let gone = false;
      void engine.whenDrawn(60_000).then(() => (gone = true));
      engine.destroy();
      assert.equal(await until(() => gone), true);
    } finally {
      if (shim)
        for (const key of ["requestAnimationFrame", "cancelAnimationFrame"])
          delete (globalThis as Record<string, unknown>)[key];
    }
  });
  it("converts GeoJSON geometry to SDK geometry JSON", () => {
    assert.deepEqual(geojsonToArcgisGeometry({ type: "Point", coordinates: [1, 2] }), {
      type: "point",
      x: 1,
      y: 2,
      spatialReference: { wkid: 4326 },
    });
    const multi = geojsonToArcgisGeometry({
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
        [
          [
            [2, 2],
            [3, 2],
            [3, 3],
            [2, 2],
          ],
        ],
      ],
    });
    assert.equal((multi as unknown as { rings: unknown[] }).rings.length, 2);
    assert.equal(geojsonToArcgisGeometry({ type: "GeometryCollection", geometries: [] }), null);
  });
});

describe("ArcgisEngine controls", () => {
  it("bridges native layer toggles to the store without feeding store updates back", () => {
    const changes: [string, boolean][] = [];
    const { engine, created, fireWatchers, widgets } = makeEngine({
      onLayerVisibilityChange: (id, visible) => changes.push([id, visible]),
    });
    const layer = geojsonLayer({
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
          {
            type: "Feature",
            properties: {},
            geometry: {
              type: "LineString",
              coordinates: [
                [0, 0],
                [1, 1],
              ],
            },
          },
        ],
      },
    });
    engine.syncLayers([layer]);
    const native = created.find((item) => item.kind === "geojson")!;
    assert.equal(native.listMode, "hide-children");
    assert.equal(created.filter((item) => item.kind === "geojson")[1].listMode, "hide");
    assert.ok(widgets.some((widget) => widget.kind === "LayerList"));
    native.visible = false;
    fireWatchers();
    assert.deepEqual(changes, [[layer.id, false]]);
    engine.syncLayers([{ ...layer, visible: false }]);
    fireWatchers();
    assert.equal(changes.length, 1);
    engine.syncLayers([]);
    native.visible = true;
    fireWatchers();
    assert.equal(changes.length, 1);
    engine.destroy();
    assert.ok(widgets.every((widget) => widget.destroyed));
  });

  it("replaces the SDK's default UI with the Controls menu's default set", () => {
    using _document = withDocument();
    const { engine, widgets, uiAdds, rawView } = makeEngine();
    assert.deepEqual(rawView.ui.components, []);
    // Fullscreen, compass and scale are on by default; navigation (zoom) and
    // geolocate are off, as on MapLibre. Globe and terrain have no SDK
    // equivalent and are skipped. Attribution is the view's own rendering
    // (`attributionVisible`), not a widget, and can never be turned off.
    assert.equal(rawView.attributionVisible, true);
    // The scale bar is the 2D map's own control, not an SDK widget.
    assert.deepEqual(
      widgets.map((w) => w.kind),
      ["Fullscreen", "Compass"],
    );
    assert.deepEqual(
      uiAdds.map((entry) => entry.position),
      ["top-right", "top-right", "bottom-left"],
    );
    assert.match((uiAdds[2].component as { className: string }).className, /maplibregl-ctrl-scale/);
    assert.equal(engine.setBuiltInControlVisible("navigation", true), true);
    assert.equal(widgets.at(-1)?.kind, "Zoom");
    assert.equal(engine.setBuiltInControlVisible("attribution", false), false);
    assert.equal(engine.setBuiltInControlVisible("globe", true), false);
    assert.equal(engine.setBuiltInControlVisible("layer-control", true), false);
    // Repositioning re-mounts into the new corner.
    assert.equal(engine.setBuiltInControlPosition("scale", "bottom-right"), true);
    assert.equal(engine.getBuiltInControlPosition("scale"), "bottom-right");
    assert.equal(uiAdds.at(-1)?.position, "bottom-right");
    // Missing controls are rejected before consulting the plugin control host.
    assert.equal(engine.addControl(undefined as never), false);
    assert.equal(engine.capabilities.domControls, true);
  });
  it("keeps MapLibre's corner order when a control mounts after its neighbours", () => {
    const { document } = parseHTML("<html><body></body></html>");
    const previous = globalThis.document;
    (globalThis as { document: unknown }).document = document;
    try {
      const { engine, uiAdds } = makeSceneEngine("global", {
        onProjectionToggle: () => {},
        onLayerVisibilityChange: () => {},
      });
      const topRight = () =>
        uiAdds.filter((entry) => entry.position === "top-right").map((entry) => entry.index);
      // Fullscreen, compass, globe, then the layer list, as on MapLibre.
      assert.deepEqual(topRight(), [0, 1, 2, 3]);
      // Shown again from the Controls menu, the globe slots back in before
      // the layer list instead of being appended after it.
      engine.setBuiltInControlVisible("globe", false);
      engine.setBuiltInControlVisible("globe", true);
      assert.equal(uiAdds.at(-1)?.index, 2);
      // A control in another corner does not count towards the index.
      engine.setBuiltInControlPosition("compass", "bottom-left");
      engine.setBuiltInControlVisible("globe", false);
      engine.setBuiltInControlVisible("globe", true);
      assert.equal(uiAdds.at(-1)?.index, 1);
      // Moved into the same corner, the scale bar goes before the layer list,
      // which MapLibre mounts only once the style loads.
      engine.setBuiltInControlPosition("scale", "top-right");
      assert.equal(uiAdds.at(-1)?.index, 2);
    } finally {
      (globalThis as { document: unknown }).document = previous;
    }
  });
  it("mounts moved controls in the corners an earlier view reported", () => {
    using _document = withDocument();
    const moves: [string, string][] = [];
    const { engine, uiAdds } = makeEngine({
      controlPositions: { compass: "bottom-left" },
      onControlPositionChange: (control, position) => moves.push([control, position]),
    });
    // Fullscreen, compass, scale: the compass lands where it was moved to.
    assert.deepEqual(
      uiAdds.map((entry) => entry.position),
      ["top-right", "bottom-left", "bottom-left"],
    );
    engine.setBuiltInControlPosition("scale", "top-left");
    assert.deepEqual(moves, [["scale", "top-left"]]);
  });
  it("forwards the scale unit and compass label to the widgets", () => {
    using _document = withDocument();
    const { engine, widgets, uiAdds } = makeEngine();
    const scale = uiAdds[2].component as { textContent: string };
    const apply = (scaleUnit: MapPreferences["scaleUnit"]) =>
      engine.applyMapPreferences({
        minZoom: 0,
        maxZoom: 24,
        maxPitch: 85,
        renderWorldCopies: true,
        restrictBounds: false,
        bounds: [-180, -85, 180, 85],
        projection: "mercator",
        scaleUnit,
      } as MapPreferences);
    apply("imperial");
    assert.match(scale.textContent, / mi$/);
    // The SDK's own scale bar had no nautical miles.
    apply("nautical");
    assert.match(scale.textContent, / nmi$/);
    engine.setCompassLabel("Reset");
    assert.equal(widgets.find((w) => w.kind === "Compass")?.label, "Reset");
  });
});

/** Install a DOM for the controls that build their own elements. */
function withDocument(): Disposable {
  const { document } = parseHTML("<html><body></body></html>");
  const previous = globalThis.document;
  (globalThis as { document: unknown }).document = document;
  return {
    [Symbol.dispose]() {
      (globalThis as { document: unknown }).document = previous;
    },
  };
}

describe("ArcgisEngine layer sync", () => {
  beforeEach(() => {
    useAppStore.getState().newProject();
  });
  it("draws buffers once their code is loaded, with no change to the layers", async () => {
    const { engine, layers, view } = makeEngine();
    const style = { ...DEFAULT_LAYER_STYLE, geometryGenerator: "buffer" } as const;
    engine.syncLayers([{ ...SQUARE, style }]);
    const before = layers.items.length;
    assert.ok(engine.getRenderStatus().pending.includes("Buffer geometry"));
    let captured = 0;
    view.takeScreenshot = async () => {
      captured = layers.items.length;
      return { dataUrl: "data:image/png;base64,", data: {} as ImageData };
    };
    const capture = engine.captureImage();
    const doomed = makeEngine();
    doomed.engine.syncLayers([{ ...SQUARE, style }]);
    const abortedCapture = doomed.engine.captureImage();
    doomed.engine.destroy();
    await assert.rejects(abortedCapture, /destroyed during capture/);
    await loadGeometryBuffer();
    await new Promise(setImmediate);
    assert.ok(!engine.getRenderStatus().pending.includes("Buffer geometry"));
    assert.equal(layers.items.length, before + 1);
    await capture;
    assert.equal(captured, before + 1, "the screenshot has the buffers");
  });
  it("builds one SDK layer per geometry kind and stacks them in store order", () => {
    const { engine, layers, created } = makeEngine();
    const other = geojsonLayer({
      id: "layer-b",
      name: "Layer B",
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
        ],
      },
    });
    // Store order is bottom to top: B above A.
    engine.syncLayers([SQUARE, other]);
    const kinds = layers.items.map((l) => `${l.kind}:${l.title}`);
    assert.deepEqual(kinds, ["geojson:Layer A", "geojson:Layer A", "geojson:Layer B"]);
    const square = created.filter((l) => l.title === "Layer A");
    assert.deepEqual(
      square.map((l) => l.props.geometryType),
      ["polygon", "point"],
    );
    assert.ok(String(square[0].props.url).startsWith("blob:"));
    assert.equal((square[0].props.renderer as { type: string }).type, "simple");
    // Reordering the store reorders the map without rebuilding.
    engine.syncLayers([other, SQUARE]);
    assert.deepEqual(
      layers.items.map((l) => l.title),
      ["Layer B", "Layer A", "Layer A"],
    );
    assert.equal(created.length, 3);
  });
  it("applies visibility, opacity and simple style changes in place, rebuilds on structural changes, removes on drop", () => {
    const { engine, layers, created } = makeEngine();
    engine.syncLayers([SQUARE]);
    const before = [...layers.items];
    engine.syncLayers([{ ...SQUARE, visible: false, opacity: 0.4 }]);
    assert.equal(created.length, 2);
    assert.ok(before.every((l) => l.visible === false && l.opacity === 0.4));
    // Simple single-symbol style edits update the native renderer in place without rebuilding.
    engine.syncLayers([{ ...SQUARE, style: { ...DEFAULT_LAYER_STYLE, fillColor: "#ff0000" } }]);
    assert.equal(created.length, 2);
    assert.ok(before.every((l) => !l.destroyed));
    const updatedSymbol = (before[0].renderer as { symbol: { color: number[] } }).symbol;
    assert.deepEqual(updatedSymbol.color.slice(0, 3), [255, 0, 0]);
    // Adding labels requires rebuilding the native GeoJSONLayer.
    engine.syncLayers([
      {
        ...SQUARE,
        style: {
          ...DEFAULT_LAYER_STYLE,
          fillColor: "#ff0000",
          labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "name" },
        },
      },
    ]);
    assert.equal(created.length, 4);
    assert.ok(before.every((l) => l.destroyed));
    const rebuilt = layers.items[0];
    const symbol = (rebuilt.renderer as { symbol: { color: number[] } }).symbol;
    assert.deepEqual(symbol.color.slice(0, 3), [255, 0, 0]);
    engine.syncLayers([]);
    assert.equal(layers.length, 0);
    assert.ok(created.every((l) => l.destroyed));
  });
  it("records a compile failure against the layer and clears it when the layer goes", () => {
    const { engine } = makeEngine();
    const archive = geojsonLayer({
      id: "pm",
      name: "Archive",
      geojson: undefined,
      type: "pmtiles",
      source: { url: "https://x/a.pmtiles", encoding: "mlt" },
    });
    engine.syncLayers([archive]);
    assert.match(engine.getRenderStatus().errors.join(), /Archive: ArcGIS requires MVT/);
    engine.syncLayers([{ ...archive, visible: false }]);
    assert.deepEqual(engine.getRenderStatus().errors, []);
  });
  it("names a plugin-drawn layer it cannot show in the banner, while visible", () => {
    const { engine } = makeEngine();
    const mirror = {
      ...geojsonLayer({ id: "pc", name: "Sentinel-2", geojson: undefined }),
      type: "raster" as const,
      source: { sourceId: "pc" },
      metadata: { externalNativeLayer: true, nativeLayerIds: ["pc-layer"] },
    };
    engine.syncLayers([mirror]);
    assert.match(engine.getRenderStatus().errors.join(), /Sentinel-2: drawn by a plugin/);
    engine.syncLayers([{ ...mirror, visible: false }]);
    assert.deepEqual(engine.getRenderStatus().errors, []);
  });
  it("draws raster and service records through the SDK's layer classes", () => {
    const { engine, layers } = makeEngine();
    engine.syncLayers([
      {
        ...geojsonLayer({ id: "xyz", name: "Tiles", geojson: undefined }),
        type: "xyz",
        source: { type: "raster", tiles: ["https://t/{z}/{x}/{y}.png"], attribution: "© T" },
      },
      {
        ...geojsonLayer({ id: "fs", name: "Service", geojson: undefined }),
        type: "arcgis",
        source: { type: "geojson", url: "https://h/rest/services/X/FeatureServer/0" },
      },
    ]);
    assert.deepEqual(
      layers.items.map((l) => l.kind),
      ["web-tile", "feature"],
    );
    assert.equal(layers.items[0].props.urlTemplate, "https://t/{level}/{col}/{row}.png");
    assert.equal(layers.items[0].props.copyright, "© T");
    // Story exports rebuild the layer in MapLibre, so they get the store template.
    assert.deepEqual(engine.getLayerRasterSource("xyz"), {
      type: "raster",
      tiles: ["https://t/{z}/{x}/{y}.png"],
      attribution: "© T",
    });
  });
  it("draws TMS and bounding-box templates through a custom tile layer", () => {
    const { engine, layers } = makeEngine();
    engine.syncLayers([
      {
        ...geojsonLayer({ id: "tms", name: "TMS", geojson: undefined }),
        type: "xyz",
        source: { type: "raster", tiles: ["https://t/{z}/{x}/{y}.png"], scheme: "tms" },
      },
    ]);
    assert.deepEqual(
      layers.items.map((l) => l.kind),
      ["template-tile"],
    );
    assert.equal(engine.getRenderStatus().errors.length, 0);
    assert.deepEqual(engine.getLayerRasterSource("tms"), {
      type: "raster",
      tiles: ["https://t/{z}/{x}/{y}.png"],
      scheme: "tms",
      tileSize: 256,
      minzoom: 0,
      maxzoom: 22,
    });
  });
  it("applies the raster effect and blend mode in place, the effect to rasters only", () => {
    const { engine, created, layers } = makeEngine();
    const tiles = {
      ...geojsonLayer({ id: "xyz", name: "Tiles", geojson: undefined }),
      type: "xyz" as const,
      source: { type: "raster", tiles: ["https://t/{z}/{x}/{y}.png"] },
    };
    engine.syncLayers([tiles, SQUARE]);
    const count = created.length;
    engine.syncLayers([
      { ...tiles, style: { ...DEFAULT_LAYER_STYLE, rasterSaturation: -1, blendMode: "multiply" } },
      { ...SQUARE, style: { ...DEFAULT_LAYER_STYLE, rasterSaturation: -1 } },
    ]);
    const raster = layers.items.find((l) => l.kind === "web-tile")!;
    assert.equal(raster.effect, "brightness(1) contrast(1) saturate(0) hue-rotate(0deg)");
    assert.equal(raster.blendMode, "multiply");
    assert.ok(layers.items.filter((l) => l.kind === "geojson").every((l) => l.effect === null));
    // The tile layer was not rebuilt for a slider change.
    assert.ok(layers.items.includes(created.find((l) => l.kind === "web-tile")!));
    assert.ok(created.length >= count);
  });
  it("changes a GeoJSON layer's blend mode in place", () => {
    const { engine, created } = makeEngine();
    engine.syncLayers([SQUARE]);
    const count = created.length;
    engine.syncLayers([{ ...SQUARE, style: { ...DEFAULT_LAYER_STYLE, blendMode: "multiply" } }]);
    assert.equal(created.length, count, "no native layer was rebuilt");
    assert.ok(created.slice(-2).every((layer) => layer.blendMode === "multiply"));
  });
  it("hands story exports plain HTTP tile templates for service and desktop WMS layers", () => {
    const { engine } = makeEngine();
    const service = (id: string, url: string, metadata = {}) => ({
      ...geojsonLayer({ id, name: id, geojson: undefined }),
      type: "arcgis" as const,
      source: { url },
      metadata,
    });
    engine.syncLayers([
      service("tiled", "https://h/rest/services/A/MapServer/", { arcgisTiled: true }),
      service("dynamic", "https://h/rest/services/B/MapServer"),
      service("imagery", "https://h/rest/services/C/ImageServer"),
    ]);
    assert.deepEqual(engine.getLayerRasterSource("tiled")?.tiles, [
      "https://h/rest/services/A/MapServer/tile/{z}/{y}/{x}",
    ]);
    assert.match(
      String((engine.getLayerRasterSource("dynamic")?.tiles as string[])[0]),
      /^https:\/\/h\/rest\/services\/B\/MapServer\/export\?bbox=\{bbox-epsg-3857\}/,
    );
    assert.match(
      String((engine.getLayerRasterSource("imagery")?.tiles as string[])[0]),
      /ImageServer\/exportImage\?/,
    );
  });
  it("draws a raw-LERC image service with ImageryTileLayer", () => {
    const { engine, created } = makeEngine();
    engine.syncLayers([
      {
        ...geojsonLayer({ id: "wind", name: "wind", geojson: undefined }),
        type: "arcgis" as const,
        source: { url: "https://h/rest/services/W/ImageServer" },
        metadata: { arcgisRawTiles: true },
      },
    ]);
    const native = created.find((layer) => layer.kind === "imagery-tile");
    assert.ok(native, "an ImageryTileLayer was created");
    assert.equal(native.props.url, "https://h/rest/services/W/ImageServer");
    assert.ok(!created.some((layer) => layer.kind === "imagery"));
    // Its LERC tiles have no plain raster template to hand an export.
    assert.equal(engine.getLayerRasterSource("wind"), null);
    assert.equal(native.props.customParameters, undefined);
  });
  it("sends a tiled imagery layer's token as a custom request parameter", () => {
    const { engine, created } = makeEngine();
    engine.syncLayers([
      {
        ...geojsonLayer({ id: "secured", name: "secured", geojson: undefined }),
        type: "raster" as const,
        source: {
          type: "raster",
          tiles: ["https://h/rest/services/W/ImageServer/tile/{z}/{y}/{x}?token=abc"],
        },
        sourcePath: "https://h/rest/services/W/ImageServer",
        metadata: { sourceKind: "arcgis-image-service", arcgisRawTiles: true },
      },
    ]);
    const native = created.find((layer) => layer.kind === "imagery-tile");
    assert.ok(native, "an ImageryTileLayer was created");
    assert.equal(native.props.url, "https://h/rest/services/W/ImageServer");
    assert.deepEqual(native.props.customParameters, { token: "abc" });
  });
  it("fades a story chapter's layer opacity over the transition", () => {
    const { engine, created } = makeEngine();
    const frames: FrameRequestCallback[] = [];
    const previous = {
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };
    Object.assign(globalThis, {
      requestAnimationFrame: (cb: FrameRequestCallback) => frames.push(cb),
      cancelAnimationFrame: () => {},
    });
    try {
      engine.syncLayers([SQUARE]);
      const native = created.at(-1)!;
      const start = performance.now();
      engine.setStoryLayerOpacity(SQUARE.id, 0, 1000);
      // Still where it was until frames run.
      assert.equal(native.opacity, 1);
      frames.shift()!(start + 500);
      assert.ok(native.opacity > 0.3 && native.opacity < 0.7, String(native.opacity));
      frames.shift()!(start + 2000);
      assert.equal(native.opacity, 0);
      assert.equal(frames.length, 0);
      // No duration applies at once.
      engine.setStoryLayerOpacity(SQUARE.id, 0.5);
      assert.equal(native.opacity, 0.5);
    } finally {
      Object.assign(globalThis, previous);
    }
  });
  it("reuses a GeoJSON plan across opacity, visibility, name and simple style changes", () => {
    const { engine, created } = makeEngine();
    engine.syncLayers([SQUARE]);
    const count = created.length;
    const native = created[count - 1];
    engine.syncLayers([{ ...SQUARE, opacity: 0.4, visible: false, name: "Renamed" }]);
    assert.equal(created.length, count);
    assert.equal(native.opacity, 0.4);
    assert.equal(native.visible, false);
    assert.equal(native.title, "Renamed");
    // Simple fill color updates the renderer in place without rebuilding.
    engine.syncLayers([{ ...SQUARE, style: { ...DEFAULT_LAYER_STYLE, fillColor: "#00ff00" } }]);
    assert.equal(created.length, count);
    const updatedSymbol = (native.renderer as { symbol: { color: number[] } }).symbol;
    assert.deepEqual(updatedSymbol.color.slice(0, 3), [0, 255, 0]);
    // Structural changes (such as enabling labels) still rebuild.
    engine.syncLayers([
      {
        ...SQUARE,
        style: {
          ...DEFAULT_LAYER_STYLE,
          fillColor: "#00ff00",
          labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "name" },
        },
      },
    ]);
    assert.ok(created.length > count);
  });
  it("recompiles zoom-dependent layers when the integer zoom changes", () => {
    const { engine, created, rawView, fireWatchers } = makeEngine();
    engine.syncLayers([
      { ...SQUARE, style: { ...DEFAULT_LAYER_STYLE, strokeWidthUnit: "meters", strokeWidth: 100 } },
    ]);
    const count = created.length;
    const polygonLayer = created[0];
    const widthAtZoom5 = (polygonLayer.renderer as { symbol: { outline?: { width?: unknown } } })
      .symbol.outline?.width;
    fireWatchers();
    assert.equal(created.length, count);
    assert.equal(
      (polygonLayer.renderer as { symbol: { outline?: { width?: unknown } } }).symbol.outline
        ?.width,
      widthAtZoom5,
    );
    rawView.zoom = 9;
    fireWatchers();
    // Zoom-dependent stroke width updates the renderer in place without recreating the layer.
    assert.equal(created.length, count);
    const widthAtZoom9 = (polygonLayer.renderer as { symbol: { outline?: { width?: unknown } } })
      .symbol.outline?.width;
    assert.notEqual(widthAtZoom9, widthAtZoom5);
  });
  it("rebuilds when a rule-based filter switches to a different equal-count feature subset", () => {
    const { engine, created } = makeEngine();
    const twoPolygons = geojsonLayer({
      id: "rule-polys",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "a",
            properties: { kind: "A" },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 1],
                  [0, 0],
                ],
              ],
            },
          },
          {
            type: "Feature",
            id: "b",
            properties: { kind: "B" },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [2, 2],
                  [3, 2],
                  [3, 3],
                  [2, 3],
                  [2, 2],
                ],
              ],
            },
          },
        ],
      },
      style: {
        ...DEFAULT_LAYER_STYLE,
        vectorStyleMode: "rule-based",
        vectorRules: [
          {
            id: "r1",
            label: "Only A",
            enabled: true,
            isElse: false,
            filter: JSON.stringify(["==", ["get", "kind"], "A"]),
            color: "#ff0000",
          },
          {
            id: "else",
            label: "Else",
            enabled: false,
            isElse: true,
            filter: "",
            color: "#cccccc",
          },
        ],
      },
    });
    engine.syncLayers([twoPolygons]);
    const count = created.length;
    const firstNative = created[count - 1];
    engine.syncLayers([
      {
        ...twoPolygons,
        style: {
          ...twoPolygons.style,
          vectorRules: [
            {
              id: "r1",
              label: "Only B",
              enabled: true,
              isElse: false,
              filter: JSON.stringify(["==", ["get", "kind"], "B"]),
              color: "#0000ff",
            },
            {
              id: "else",
              label: "Else",
              enabled: false,
              isElse: true,
              filter: "",
              color: "#cccccc",
            },
          ],
        },
      },
    ]);
    assert.ok(created.length > count, "expected equal-count rule change to rebuild native layer");
    assert.equal(firstNative.destroyed, true);
  });
});

describe("ArcgisEngine basemap", () => {
  it("swaps between an Esri style, translated tiles and nothing", () => {
    const { engine, map, created } = makeEngine({ hasApiKey: true });
    engine.setBasemap(undefined, "arcgis/streets");
    assert.equal(map.basemap as unknown, "arcgis/streets");
    engine.setBasemap("https://tiles.openfreemap.org/styles/liberty", undefined);
    const tiles = created.filter((l) => l.kind === "web-tile");
    assert.equal(tiles.length, 1);
    assert.ok(String(tiles[0].props.urlTemplate).includes("{level}"));
    engine.setBasemapOpacity(0.5);
    engine.setBasemapVisible(false);
    assert.equal(tiles[0].opacity, 0.5);
    assert.equal(tiles[0].visible, false);
    engine.setBasemap(BLANK_BASEMAP, undefined);
    assert.equal(map.basemap, null);
  });
  it("destroys the outgoing custom basemap when switching to an Esri style", () => {
    const { engine, map, basemaps } = makeEngine({ hasApiKey: true });
    engine.setBasemap("https://tiles.openfreemap.org/styles/liberty", undefined);
    assert.equal(basemaps.length, 1);
    engine.setBasemap(undefined, "arcgis/streets");
    assert.equal(map.basemap as unknown, "arcgis/streets");
    assert.equal(basemaps[0].destroyed, true);
  });
  it("ignores the Esri style without an API key", () => {
    const { engine, map } = makeEngine({ hasApiKey: false });
    engine.setBasemap(undefined, "arcgis/streets");
    assert.notEqual(map.basemap as unknown, "arcgis/streets");
    assert.ok(map.basemap);
  });
});

describe("ArcgisEngine partial layer construction (#3697)", () => {
  it("destroys the parts already built when a later part fails to construct", () => {
    const fake = makeEngine();
    const layerClasses = fake.sdk.layers as unknown as Record<string, unknown>;
    const Real = layerClasses.GeoJSONLayer as new (props: Record<string, unknown>) => FakeLayer;
    let built = 0;
    layerClasses.GeoJSONLayer = function (props: Record<string, unknown>) {
      if (++built === 2) throw new Error("second part failed");
      return new Real(props);
    };
    // SQUARE is mixed geometry: a polygon part and a point part.
    fake.engine.syncLayers([SQUARE]);
    const parts = fake.created.filter((l) => l.kind === "geojson");
    assert.equal(parts.length, 1);
    assert.equal(parts[0].destroyed, true, "the first part is not stranded");
    assert.equal(fake.layers.items.length, 0);
    // The failure is reported on the layer rather than thrown out of the sync.
    assert.match(String(fake.engine["errors"].get("layer:layer-a")), /second part failed/);
  });

  it("destroys every part when map.add fails part way", () => {
    const fake = makeEngine();
    const map = fake.map as unknown as { add: (layer: FakeLayer) => void };
    const realAdd = map.add;
    let adds = 0;
    map.add = (layer) => {
      if (++adds === 1) return realAdd(layer);
      throw new Error("add failed");
    };
    // An inverted-fill mask plus the polygon and point parts: three layers, so
    // one is still unadded when the second add throws.
    fake.engine.syncLayers([{ ...SQUARE, style: { ...SQUARE.style, invertedFillEnabled: true } }]);
    const parts = fake.created.filter((l) => l.kind === "geojson");
    assert.equal(parts.length, 3);
    assert.ok(
      parts.every((part) => part.destroyed),
      "no part is left undestroyed",
    );
    assert.equal(fake.layers.items.length, 0);
  });
});

describe("ArcgisEngine picking and highlight", () => {
  it("resolves hit graphics to the store's feature identity and answers the sync identify", async () => {
    const { engine, layers, setHitResults } = makeEngine();
    engine.syncLayers([SQUARE]);
    const polygonLayer = layers.items.find((l) => l.props.geometryType === "polygon")!;
    setHitResults([
      {
        type: "graphic",
        graphic: { attributes: { [ARCGIS_ID_FIELD]: "sq" }, layer: polygonLayer },
      },
      {
        type: "graphic",
        graphic: { attributes: { [ARCGIS_ID_FIELD]: "sq" }, layer: polygonLayer },
      },
    ]);
    const features = await engine.identifyFeaturesAt({ x: 0.5, y: 0.5 });
    assert.equal(features.length, 1);
    assert.equal(features[0].layerId, "layer-a");
    assert.equal(features[0].featureId, "sq");
    assert.deepEqual(features[0].properties, { name: "Square" });
    assert.equal(features[0].geometry?.type, "Polygon");
    assert.equal(engine.identifyFeatures([0.5, 0.5]).length, 1);
    assert.equal(engine.identifyFeatures([3, 3]).length, 0);
    assert.equal(engine.identifyFeatures([0.5, 0.5], "other").length, 0);
  });
  it("does not identify the companion layers a style draws", async () => {
    const { engine, layers, setHitResults } = makeEngine();
    engine.syncLayers([{ ...SQUARE, style: { ...SQUARE.style, invertedFillEnabled: true } }]);
    const polygons = layers.items.filter((l) => l.props.geometryType === "polygon");
    // The mask under the square's own polygon layer.
    assert.equal(polygons.length, 2);
    setHitResults(
      polygons.map((layer) => ({
        type: "graphic",
        graphic: { attributes: { [ARCGIS_ID_FIELD]: "sq" }, layer },
      })),
    );
    const features = await engine.identifyFeaturesAt({ x: 0.5, y: 0.5 });
    assert.equal(features.length, 1);
    setHitResults([
      { type: "graphic", graphic: { attributes: { gl__sym: "s0" }, layer: polygons[0] } },
    ]);
    assert.deepEqual(await engine.identifyFeaturesAt({ x: 5, y: 5 }), []);
  });
  it("skips cluster graphics instead of reporting their object id as a feature", async () => {
    const { engine, layers, setHitResults } = makeEngine();
    engine.syncLayers([SQUARE]);
    const pointLayer = layers.items.find((l) => l.props.geometryType === "point")!;
    setHitResults([
      {
        type: "graphic",
        graphic: {
          attributes: { OBJECTID: 1, cluster_count: 12 },
          layer: pointLayer,
          isAggregate: true,
        },
      },
    ]);
    assert.deepEqual(await engine.identifyFeaturesAt({ x: 5, y: 5 }), []);
  });
  it("answers an arbitrary coordinate synchronously from the store's geometry", () => {
    const { engine } = makeEngine();
    engine.syncLayers([SQUARE]);
    // Inside the polygon, without any prior hit test.
    const inside = engine.identifyFeatures([0.25, 0.75]);
    assert.equal(inside.length, 1);
    assert.equal(inside[0].featureId, "sq");
    assert.deepEqual(inside[0].properties, { name: "Square" });
    // The point feature, within the pixel tolerance at the fake view's zoom.
    const dot = engine.identifyFeatures([5.0001, 5]);
    assert.equal(dot.length, 1);
    assert.equal(dot[0].featureId, "1");
    assert.equal(engine.identifyFeatures([8, 8]).length, 0);
    assert.equal(engine.identifyFeatures([0.25, 0.75], "other").length, 0);
    // Hidden layers and filtered-out features are not picked.
    engine.syncLayers([{ ...SQUARE, visible: false }]);
    assert.equal(engine.identifyFeatures([0.25, 0.75]).length, 0);
    engine.syncLayers([{ ...SQUARE, embedFilter: ["==", ["get", "name"], "Dot"] }]);
    assert.equal(engine.identifyFeatures([0.25, 0.75]).length, 0);
  });
  it("takes a service feature's geometry and object id from the hit graphic", async () => {
    const { engine, layers, setHitResults } = makeEngine();
    engine.syncLayers([
      {
        ...geojsonLayer({ id: "fs", name: "Service", geojson: undefined }),
        type: "arcgis",
        source: { type: "geojson", url: "https://h/rest/services/X/FeatureServer/0" },
      },
    ]);
    const service = layers.items[0];
    setHitResults([
      {
        type: "graphic",
        graphic: {
          attributes: { OBJECTID: 7, NAME: "Parcel" },
          layer: service,
          geometry: {
            type: "polygon",
            rings: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
            spatialReference: { wkid: 4326 },
          },
        },
      },
    ]);
    const [feature] = await engine.identifyFeaturesAt({ x: 0, y: 0 });
    assert.equal(feature.layerId, "fs");
    assert.equal(feature.featureId, "7");
    assert.deepEqual(feature.properties, { OBJECTID: 7, NAME: "Parcel" });
    assert.equal(feature.geometry?.type, "Polygon");
  });
  it("styles, highlights and reads back a native FeatureServer layer", async () => {
    const { engine, layers, setHitResults, map } = makeEngine();
    const record = {
      ...geojsonLayer({ id: "fs", name: "Service", geojson: undefined }),
      type: "arcgis" as const,
      source: { type: "geojson", url: "https://h/rest/services/X/FeatureServer/0" },
    };
    // The layer draws with its style once the service's geometry type is known.
    engine.syncLayers([{ ...record, style: { ...DEFAULT_LAYER_STYLE, fillColor: "#ff0000" } }]);
    const service = layers.items[0] as (typeof layers.items)[0] & {
      geometryType?: string;
      queryFeatures?: unknown;
    };
    service.geometryType = "polygon";
    await new Promise((resolve) => setTimeout(resolve, 0));
    const renderer = service.renderer as { symbol: { type: string; color: number[] } };
    assert.equal(renderer.symbol.type, "simple-fill");
    assert.deepEqual(renderer.symbol.color.slice(0, 3), [255, 0, 0]);
    // A hit leaves the feature's geometry behind for its highlight.
    setHitResults([
      {
        type: "graphic",
        graphic: {
          attributes: { OBJECTID: 7 },
          layer: service,
          geometry: {
            type: "polygon",
            rings: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
            spatialReference: { wkid: 4326 },
          },
        },
      },
    ]);
    await engine.identifyFeaturesAt({ x: 0, y: 0 });
    const before = (map.layers as unknown as { items: unknown[] }).items.length;
    engine.highlightFeature(engine["layers"][0], "7");
    assert.equal((map.layers as unknown as { items: unknown[] }).items.length, before + 1);
    // GeoJSON comes from a service query.
    service.queryFeatures = async () => ({
      features: [
        {
          attributes: { OBJECTID: 1, NAME: "A" },
          geometry: { type: "point", x: 3, y: 4, spatialReference: { wkid: 4326 } },
          layer: null,
        },
      ],
    });
    (service as { objectIdField?: string }).objectIdField = "OBJECTID";
    const collection = await engine.getLayerGeoJson("fs");
    assert.equal(collection?.features.length, 1);
    assert.equal(collection?.features[0].id, 1);
    assert.deepEqual(collection?.features[0].properties, { OBJECTID: 1, NAME: "A" });
    // A service past its record limit is paged.
    const starts: unknown[] = [];
    service.queryFeatures = async (query: { start?: number; num?: number }) => {
      starts.push(query.start === undefined ? undefined : [query.start, query.num]);
      const start = query.start ?? 0;
      return {
        exceededTransferLimit: start === 0,
        features: [
          {
            attributes: { OBJECTID: start + 1 },
            geometry: { type: "point", x: 3, y: 4, spatialReference: { wkid: 4326 } },
            layer: null,
          },
        ],
      };
    };
    assert.equal((await engine.getLayerGeoJson("fs"))?.features.length, 2);
    // Later pages ask for as many rows as the first page returned.
    assert.deepEqual(starts, [undefined, [1, 1]]);
    // A service that ignores the offset keeps sending its first page: stop.
    let calls = 0;
    service.queryFeatures = async () => {
      calls++;
      return {
        exceededTransferLimit: true,
        features: [
          {
            attributes: { OBJECTID: 1 },
            geometry: { type: "point", x: 3, y: 4, spatialReference: { wkid: 4326 } },
            layer: null,
          },
        ],
      };
    };
    assert.equal((await engine.getLayerGeoJson("fs"))?.features.length, 1);
    assert.equal(calls, 2);
  });
  describe("synchronous identify cache (#3697)", () => {
    const SERVICE = {
      ...geojsonLayer({ id: "fs", name: "Service", geojson: undefined }),
      type: "arcgis" as const,
      source: { type: "geojson", url: "https://h/rest/services/X/FeatureServer/0" },
    };
    /** A service hit at (0.5, 0.5); its features are only reachable by hit test. */
    function serviceHit(fake: ReturnType<typeof makeEngine>) {
      const service = fake.layers.items.find((l) => l.kind === "feature")!;
      fake.setHitResults([
        {
          type: "graphic",
          graphic: {
            attributes: { OBJECTID: 7 },
            layer: service,
            geometry: { type: "point", x: 0.5, y: 0.5, spatialReference: { wkid: 4326 } },
          },
        },
      ]);
    }

    it("does not answer an unscoped lookup from a layer-scoped hit", async () => {
      const fake = makeEngine();
      fake.engine.syncLayers([SQUARE, SERVICE]);
      serviceHit(fake);
      await fake.engine.identifyFeaturesAt({ x: 0.5, y: 0.5 }, "fs");
      // The square under the same point is found from the store's geometry.
      const ids = fake.engine.identifyFeatures([0.5, 0.5]).map((f) => f.layerId);
      assert.ok(ids.includes("layer-a"), `expected the square, got ${JSON.stringify(ids)}`);
      // The scoped lookup it was taken for is still served from the cache.
      assert.equal(fake.engine.identifyFeatures([0.5, 0.5], "fs")[0]?.featureId, "7");
    });

    it("drops the cached hit when a sync hides a layer, but not on an opacity change", async () => {
      const fake = makeEngine();
      fake.engine.syncLayers([SERVICE]);
      serviceHit(fake);
      await fake.engine.identifyFeaturesAt({ x: 0.5, y: 0.5 });
      fake.engine.syncLayers([{ ...SERVICE, opacity: 0.4 }]);
      assert.equal(fake.engine.identifyFeatures([0.5, 0.5]).length, 1);
      fake.engine.syncLayers([{ ...SERVICE, opacity: 0.4, visible: false }]);
      assert.deepEqual(fake.engine.identifyFeatures([0.5, 0.5]), []);
    });

    it("does not let a hit test that spans a layer change repopulate the cache", async () => {
      const fake = makeEngine();
      fake.engine.syncLayers([SERVICE]);
      serviceHit(fake);
      const pending = fake.engine.identifyFeaturesAt({ x: 0.5, y: 0.5 });
      fake.engine.syncLayers([{ ...SERVICE, visible: false }]);
      // The caller still gets the answer it asked for...
      assert.equal((await pending).length, 1);
      // ...but later synchronous lookups do not reuse it.
      assert.deepEqual(fake.engine.identifyFeatures([0.5, 0.5]), []);
    });
  });
  it("drops rows repeated across overlapping service pages by object id (#3697)", async () => {
    const { engine, layers } = makeEngine();
    engine.syncLayers([
      {
        ...geojsonLayer({ id: "fs", name: "Service", geojson: undefined }),
        type: "arcgis",
        source: { type: "geojson", url: "https://h/rest/services/X/FeatureServer/0" },
      },
    ]);
    const service = layers.items[0] as (typeof layers.items)[0] & {
      queryFeatures?: unknown;
      objectIdField?: string;
    };
    service.objectIdField = "OBJECTID";
    const point = { type: "point" as const, x: 3, y: 4, spatialReference: { wkid: 4326 } };
    const starts: unknown[] = [];
    // No ORDER BY support: each later page overlaps the one before it, and
    // the second even repeats the first page's first row.
    const pages: Record<string, number[]> = { first: [1, 2], 2: [1, 3], 4: [3, 4] };
    service.queryFeatures = async (query: { start?: number; num?: number }) => {
      starts.push(query.start === undefined ? undefined : [query.start, query.num]);
      const oids = pages[query.start === undefined ? "first" : String(query.start)];
      return {
        exceededTransferLimit: query.start !== 4,
        features: oids.map((oid) => ({
          attributes: { OBJECTID: oid },
          geometry: point,
          layer: null,
        })),
      };
    };
    const collection = await engine.getLayerGeoJson("fs");
    assert.deepEqual(
      collection?.features.map((f) => f.id),
      [1, 2, 3, 4],
    );
    // The next offset counts the rows the service sent, not the kept ones.
    assert.deepEqual(starts, [undefined, [2, 2], [4, 2]]);
  });
  it("keeps synchronous control results when a native hit test outlives the engine", async () => {
    const { setArcgisControlPicker } = await import("../packages/map/src/arcgis-control-adapters");
    const { engine, setHitResults } = makeEngine();
    const external = {
      layerId: "query",
      featureId: "12",
      properties: { NAME: "station" },
      geometry: null,
    };
    setArcgisControlPicker(engine.getView()!, () => [external]);
    engine.syncLayers([SQUARE]);
    setHitResults([
      { type: "graphic", graphic: { attributes: { [ARCGIS_ID_FIELD]: "sq" }, layer: null } },
    ]);
    const pending = engine.identifyFeaturesAt({ x: 0.5, y: 0.5 });
    engine.destroy();
    assert.deepEqual(await pending, [external]);
  });
  it("draws the selection as a graphics layer on top and clears it", () => {
    const { engine, layers } = makeEngine();
    engine.syncLayers([SQUARE]);
    engine.highlightFeature(SQUARE, "sq");
    assert.equal(layers.items.at(-1)?.kind, "graphics");
    assert.equal(layers.items.at(-1)?.graphics?.length, 1);
    engine.syncLayers([SQUARE]);
    assert.equal(layers.items.at(-1)?.kind, "graphics");
    engine.highlightFeature(SQUARE, null);
    assert.ok(layers.items.every((l) => l.kind !== "graphics"));
  });
  it("shows an extent as a rectangle graphic and disposes it", () => {
    const { engine, layers } = makeEngine();
    const dispose = engine.showExtent([0, 0, 1, 1]);
    assert.equal(layers.items.at(-1)?.kind, "graphics");
    dispose();
    assert.equal(layers.length, 0);
  });
  it("keeps search graphics separate from feature selection and disposes only their owner", () => {
    const { engine, layers } = makeEngine();
    engine.syncLayers([SQUARE]);
    engine.highlightFeature(SQUARE, "sq");
    const selection = layers.items.at(-1);
    const clearPoint = engine.showSearchResult({ type: "Point", coordinates: [-77.0365, 38.8977] });
    const point = layers.items.at(-1)!;
    assert.deepEqual(point.graphics!.getItemAt(0)!.geometry, {
      type: "point",
      x: -77.0365,
      y: 38.8977,
      spatialReference: { wkid: 4326 },
    });
    const ring = [
      [179, 0],
      [181, 0],
      [181, 1],
      [179, 0],
    ];
    const clearCell = engine.showSearchResult({ type: "Polygon", coordinates: [ring] });
    const cell = layers.items.at(-1)!;
    assert.equal(cell.graphics!.getItemAt(0)!.geometry?.type, "polygon");
    clearPoint();
    clearPoint();
    assert.ok(point.destroyed);
    assert.ok(layers.items.includes(cell));
    assert.ok(layers.items.includes(selection!));
    engine.clearFeatureHighlight();
    assert.ok(layers.items.includes(cell));
    engine.destroy();
    assert.ok(cell.destroyed);
    assert.doesNotThrow(clearCell);
    assert.doesNotThrow(() => engine.showSearchResult({ type: "Point", coordinates: [0, 0] })());
  });
});

describe("ArcgisEngine lifecycle", () => {
  it("destroys the view, the map layers and the widgets once", () => {
    const { engine, widgets, created, rawView } = makeEngine();
    engine.syncLayers([SQUARE]);
    engine.destroy();
    assert.ok(rawView.destroyed);
    assert.ok(created.every((l) => l.destroyed));
    assert.ok(widgets.every((w) => w.destroyed));
    assert.equal(engine.getView(), null);
    engine.destroy();
    assert.deepEqual(engine.readView(), { center: [0, 0], zoom: 2, bearing: 0, pitch: 0 });
  });
  it("uses the document for the blank background colour", () => {
    const { document } = parseHTML("<html><body></body></html>");
    const previous = globalThis.document;
    (globalThis as { document: unknown }).document = document;
    try {
      const { engine, rawView } = makeEngine();
      engine.setBlankBackgroundColor("#123456");
      assert.deepEqual(rawView.background, { type: "color", color: "#123456" });
      engine.setBlankBackgroundColor(null);
      assert.deepEqual(rawView.background, { type: "color", color: "#ffffff" });
    } finally {
      (globalThis as { document: unknown }).document = previous;
    }
  });
});

describe("ArcgisEngine 3D scenes", () => {
  it("picks the view the projection and terrain need", () => {
    assert.equal(arcgisSceneMode("mercator", false), "2d");
    assert.equal(arcgisSceneMode("mercator", true), "local");
    assert.equal(arcgisSceneMode("globe", false), "global");
    assert.equal(arcgisSceneMode("globe", true), "global");
  });

  it("reads the camera's heading and tilt as bearing and pitch", () => {
    const { engine } = makeSceneEngine();
    const view = engine.readView();
    assert.deepEqual([view.center, view.zoom, view.bearing, view.pitch], [[10, 20], 5, 30, 45]);
    assert.equal(engine.readProjection(), "globe");
    assert.equal(engine.readCameraAltitude(), 1500);
    assert.equal(makeSceneEngine("local").engine.readProjection(), "mercator");
    // A MapView has no camera to report.
    assert.equal(makeEngine().engine.readCameraAltitude(), null);
    assert.equal(makeEngine().engine.readProjection(), "mercator");
  });

  it("points arrows with a bearing by the scene's heading, again after each turn", () => {
    const arrowLayer = (direction: "sides" | "bearing") =>
      geojsonLayer({
        id: direction,
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { speed: 5, to: 90 },
              geometry: { type: "Point", coordinates: [5, 5] },
            },
          ],
        },
        style: {
          ...DEFAULT_LAYER_STYLE,
          geometryGenerator: "arrow",
          geometryGeneratorArrowProperty: "speed",
          geometryGeneratorArrowDirection: direction,
          geometryGeneratorArrowBearingProperty: "to",
        },
      });
    const variablesOf = (layer: { renderer?: unknown }) =>
      (layer.renderer as { visualVariables?: Record<string, unknown>[] }).visualVariables;
    const turnedBy = (heading: number) => [
      {
        type: "rotation",
        rotationType: "geographic",
        valueExpression: `$feature.gl__bearing - (${heading})`,
      },
    ];

    const { engine, created, rawView, fireWatchers } = makeSceneEngine();
    engine.syncLayers([arrowLayer("bearing"), arrowLayer("sides")]);
    // Each layer's own points, then its arrows.
    const [, bearing, , sides] = created.filter((layer) => layer.kind === "geojson");
    fireWatchers();
    assert.deepEqual(variablesOf(bearing), turnedBy(30));
    rawView.camera!.heading = 200.4;
    fireWatchers();
    assert.deepEqual(variablesOf(bearing), turnedBy(200));
    assert.equal(variablesOf(sides), undefined);
    // Nothing to redraw while the heading holds.
    const { renderer } = bearing;
    fireWatchers();
    assert.equal(bearing.renderer, renderer);
    // A layer added later starts out by the current heading.
    engine.syncLayers([{ ...arrowLayer("bearing"), id: "later" }]);
    assert.deepEqual(variablesOf(created.at(-1)!), turnedBy(200));

    // A flat map turns them with itself.
    const flat = makeEngine();
    flat.rawView.rotation = 90;
    flat.engine.syncLayers([arrowLayer("bearing")]);
    flat.fireWatchers();
    assert.deepEqual(variablesOf(flat.created.at(-1)!), [
      { type: "rotation", rotationType: "geographic", field: "gl__bearing" },
    ]);
  });

  /** Points that draw nothing, like those that wind arrows are clicked through. */
  const winds = (style: Partial<typeof DEFAULT_LAYER_STYLE> = {}, id = "winds") =>
    geojsonLayer({
      id,
      geojson: {
        type: "FeatureCollection",
        features: [
          [0, 0],
          [1, 0],
          [179.8, 0],
        ].map((coordinates, index) => ({
          type: "Feature",
          id: `wind-${index}`,
          properties: { speed: index },
          geometry: { type: "Point", coordinates },
        })),
      },
      style: {
        ...DEFAULT_LAYER_STYLE,
        fillOpacity: 0,
        strokeWidth: 0,
        circleRadius: 18,
        ...style,
      },
    });

  it("keeps the nearest of the points that draw nothing, and every one that shows", async () => {
    const { engine, layers, setHitResults } = makeEngine();
    engine.syncLayers([winds(), winds({ fillOpacity: 1 }, "stations")]);
    const natives = layers.items.filter(({ props }) => props.geometryType === "point");
    assert.equal(natives.length, 2);
    const hits = (order: string[]) =>
      natives.flatMap((layer) =>
        order.map((id) => ({
          type: "graphic",
          graphic: { attributes: { [ARCGIS_ID_FIELD]: id, gl__sym: "s0" }, layer },
        })),
      );
    for (const order of [
      ["wind-0", "wind-1"],
      ["wind-1", "wind-0"],
    ]) {
      setHitResults(hits(order));
      const found = await engine.identifyFeaturesAt({ x: 0.6, y: 0 });
      const ids = (layerId: string) =>
        found.filter((hit) => hit.layerId === layerId).map(({ featureId }) => featureId);
      assert.deepEqual(ids("winds"), ["wind-1"]);
      assert.deepEqual(ids("stations"), order);
      assert.deepEqual(engine.identifyFeatures([0.6, 0], "winds").length, 1);
    }
  });

  it("preserves overlapping hidden-circle points when labels make them visible", async () => {
    const { engine, layers, setHitResults } = makeEngine();
    engine.syncLayers([
      winds(
        { labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "speed" } },
        "labeled",
      ),
    ]);
    const [native] = layers.items.filter(({ props }) => props.geometryType === "point");
    assert.ok(native);
    setHitResults(
      ["wind-0", "wind-1"].map((id) => ({
        type: "graphic",
        graphic: { attributes: { [ARCGIS_ID_FIELD]: id, gl__sym: "s0" }, layer: native },
      })),
    );
    const found = await engine.identifyFeaturesAt({ x: 0.6, y: 0 });
    assert.deepEqual(
      found.map(({ featureId }) => featureId),
      ["wind-0", "wind-1"],
    );
  });

  it("keeps the nearest hidden point on uncached synchronous identifyFeatures too", () => {
    const { engine, rawView } = makeEngine();
    rawView.scale = zoomToScale(1);
    const closeWinds = geojsonLayer({
      id: "winds",
      geojson: {
        type: "FeatureCollection",
        features: [
          [0, 0],
          [0.01, 0],
        ].map((coordinates, index) => ({
          type: "Feature",
          id: `wind-${index}`,
          properties: { speed: index },
          geometry: { type: "Point", coordinates },
        })),
      },
      style: {
        ...DEFAULT_LAYER_STYLE,
        fillOpacity: 0,
        strokeWidth: 0,
        circleRadius: 18,
      },
    });
    engine.syncLayers([closeWinds]);
    const found = engine.identifyFeatures([0.009, 0], "winds");
    assert.deepEqual(
      found.map(({ featureId }) => featureId),
      ["wind-1"],
    );
  });

  for (const [what, shown, labels] of [
    ["labels without duplicates", [{ name: "A" }, { name: "B" }], { dedupe: "unique" }],
    [
      "text markers",
      ["A", "B"].map((text) => ({ __gm_shape: "text_marker", __gm_text: text })),
      { enabled: false },
    ],
  ] as const)
    it(`keeps every point that ${what} show, and the nearest of the rest`, async () => {
      const { engine, layers, rawView, setHitResults } = makeEngine();
      rawView.scale = zoomToScale(1);
      const all = [...shown, {}, {}].map((properties, index) => ({
        type: "Feature" as const,
        id: `point-${index}`,
        properties,
        geometry: { type: "Point" as const, coordinates: [index / 100, 0] },
      }));
      engine.syncLayers([
        {
          ...winds({
            labels: {
              ...DEFAULT_LAYER_STYLE.labels,
              enabled: true,
              field: "name",
              ...labels,
            },
          }),
          geojson: { type: "FeatureCollection", features: all },
        },
      ]);
      const click = 0.028;
      const ids = (found: { featureId: string | null }[]) => found.map((hit) => hit.featureId);
      const expected = ["point-0", "point-1", "point-3"];
      assert.deepEqual(ids(engine.identifyFeatures([click, 0])), expected);

      const [native] = layers.items.filter(({ props }) => props.geometryType === "point");
      setHitResults(
        all.map(({ id }) => ({
          type: "graphic",
          graphic: { attributes: { [ARCGIS_ID_FIELD]: id, gl__sym: "s0" }, layer: native },
        })),
      );
      assert.deepEqual(ids(await engine.identifyFeaturesAt({ x: click, y: 0 })), expected);
    });

  it("goes through the points of a layer once, not on every pointer move", () => {
    const { engine, rawView } = makeEngine();
    rawView.scale = zoomToScale(1);
    const layer = winds({
      vectorStyleMode: "categorized",
      vectorStyleProperty: "speed",
      vectorStyleStops: [
        { value: 0, color: "#ff0000" },
        { value: 1, color: "#00ff00" },
      ],
    });
    engine.syncLayers([layer]);
    const { plan } = (
      engine as unknown as { natives: Map<string, { plan: { parts: { features?: unknown }[] } }> }
    ).natives.get(layer.id)!;
    let reads = 0;
    for (const part of plan.parts) {
      const { features } = part;
      Object.defineProperty(part, "features", { get: () => ((reads += 1), features) });
    }
    assert.equal(engine.identifyFeatures([0.01, 0]).length, 1);
    const once = reads;
    assert.ok(once > 0);
    assert.equal(engine.identifyFeatures([0.02, 0]).length, 1);
    engine.syncLayers([{ ...layer, opacity: 0.5 }]);
    assert.equal(engine.identifyFeatures([0.03, 0]).length, 1);
    assert.equal(reads, once);
  });

  it("finds the nearest point that draws nothing, which the scene's hit test passes over", async () => {
    const { engine, rawView, setHitResults } = makeSceneEngine();
    setHitResults([]);
    rawView.scale = zoomToScale(5);
    // 20 px to a degree, and a click past the date line is on the same globe.
    const wrap = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;
    rawView.toMap = ({ x, y }) => ({ longitude: wrap(x / 20), latitude: y / 20, x, y });
    rawView.toScreen = ({ longitude = 0, latitude = 0 }) => ({
      x: 20 * (longitude < 0 ? longitude + 360 : longitude),
      y: 20 * latitude,
    });
    const click = async (x: number, y = 0, layerId?: string) =>
      (await engine.identifyFeaturesAt({ x, y }, layerId)).map((hit) => [
        hit.featureId,
        hit.properties.speed,
      ]);

    engine.syncLayers([winds(), SQUARE]);
    assert.deepEqual(await click(8), [["wind-0", 0]]);
    assert.deepEqual(await click(12), [["wind-1", 1]]);
    assert.deepEqual(await click(20, 17), [["wind-1", 1]]);
    assert.deepEqual(await click(20, 19), []);
    assert.deepEqual(await click(20 * 180.2), [["wind-2", 2]]);
    assert.deepEqual(await click(12, 0, "winds"), [["wind-1", 1]]);
    assert.deepEqual(await click(12, 0, SQUARE.id), []);

    // What shows is left to the hit test, and so is a layer that is not drawn here.
    for (const style of [
      { fillOpacity: 0.5 },
      { strokeWidth: 1 },
      { minZoom: 6 },
      { maxZoom: 4 },
    ]) {
      engine.syncLayers([winds(style)]);
      assert.deepEqual(await click(12), [], JSON.stringify(style));
    }
    engine.syncLayers([{ ...winds(), visible: false }]);
    assert.deepEqual(await click(12), []);
  });

  it("reports non-Mercator 2D spatial references via readDisplayWkid", () => {
    const webMercator = makeEngine();
    (webMercator.rawView as { spatialReference: unknown }).spatialReference = {
      wkid: 3857,
      isWebMercator: true,
    };
    assert.equal(webMercator.engine.readDisplayWkid(), null);

    (webMercator.rawView as { spatialReference: unknown }).spatialReference = {
      wkid: 102100,
    };
    assert.equal(webMercator.engine.readDisplayWkid(), null);

    const plateCarree = makeEngine();
    (plateCarree.rawView as { spatialReference: unknown }).spatialReference = {
      wkid: 4326,
      isWebMercator: false,
      isWGS84: true,
    };
    assert.equal(plateCarree.engine.readDisplayWkid(), 4326);

    const robinson = makeEngine();
    (robinson.rawView as { spatialReference: unknown }).spatialReference = {
      wkid: 54030,
      isWebMercator: false,
    };
    assert.equal(robinson.engine.readDisplayWkid(), 54030);

    const globe = makeSceneEngine("global");
    (globe.rawView as { spatialReference: unknown }).spatialReference = {
      wkid: 4326,
      isWebMercator: false,
    };
    assert.equal(globe.engine.readDisplayWkid(), null);
  });

  it("finishes a running orientation reset when the other one starts (#4137)", async () => {
    const { engine, goTo } = makeSceneEngine();
    const last = () => goTo.at(-1) as { target: unknown; options: unknown };
    engine.resetNorth();
    assert.deepEqual(last(), { target: { heading: 0 }, options: { duration: 300 } });
    engine.resetPitch();
    assert.deepEqual(last().target, { heading: 0, tilt: 0 });
    // The goTo settling ends the reset, and with it what is carried over.
    await new Promise((resolve) => setTimeout(resolve, 0));
    engine.resetPitch();
    assert.deepEqual(last().target, { tilt: 0 });
    engine.resetNorth();
    assert.deepEqual(last().target, { heading: 0, tilt: 0 });
  });

  it("writes heading and tilt through goTo, clamped to the project's pitch limit", async () => {
    const { engine, goTo, rawView } = makeSceneEngine();
    engine.applyMapPreferences(PREFERENCES);
    assert.equal((rawView.constraints as { tilt: { max: number } }).tilt.max, 60);
    engine.applyView({ center: [1, 2], zoom: 7, bearing: 90, pitch: 75 });
    const call = goTo.at(-1) as { target: Record<string, unknown> };
    assert.deepEqual(call.target, { center: [1, 2], zoom: 7, heading: 90, tilt: 60 });
    // A pitch change alone moves the camera in a scene.
    const count = goTo.length;
    engine.applyView({ center: [1, 2], zoom: 7, bearing: 90, pitch: 20 });
    assert.equal(goTo.length, count + 1);
    engine.resetNorthPitch();
    assert.deepEqual((goTo.at(-1) as { target: unknown }).target, { heading: 0, tilt: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    engine.resetPitch();
    assert.deepEqual((goTo.at(-1) as { target: unknown }).target, { tilt: 0 });
    engine.flyTo({ bearing: 10, pitch: 30 });
    assert.deepEqual((goTo.at(-1) as { target: unknown }).target, { heading: 10, tilt: 30 });
  });

  it("drapes Esri's world elevation for terrain and exaggerates it", async () => {
    const { engine, map, elevations, definitions } = makeSceneEngine();
    const ground = (map as unknown as { ground: { layers: { items: unknown[] } } }).ground;
    assert.equal(engine.capabilities.terrain, true);
    assert.equal(engine.setTerrainEnabled(true), true);
    assert.equal(engine.isTerrainEnabled(), true);
    assert.equal(ground.layers.items.length, 1);
    assert.equal(elevations[0].props.url, ARCGIS_WORLD_ELEVATION_URL);
    // Re-applying the same preference does not rebuild the layer.
    engine.applyMapPreferences({ ...PREFERENCES, terrainEnabled: true });
    assert.equal(elevations.length, 1);

    engine.setTerrainExaggeration(2.5);
    assert.equal(engine.getTerrainExaggeration(), 2.5);
    assert.equal(elevations[0].destroyed, true);
    assert.deepEqual(ground.layers.items, [elevations[1]]);
    assert.equal(elevations[1].exaggerated, true);
    assert.equal(elevations[1].props.exaggeration, 2.5);

    // The subclass scales every height of the tile it fetched.
    const self = {
      exaggeration: 2.5,
      source: { fetchTile: async () => ({ values: new Float32Array([1, 2, 4]) }) },
    };
    const fetchTile = definitions[0].fetchTile as (
      this: unknown,
      ...args: number[]
    ) => Promise<{ values: Float32Array }>;
    assert.deepEqual([...(await fetchTile.call(self, 1, 2, 3)).values], [2.5, 5, 10]);

    // The layer the subclass loaded its tiles from goes with it.
    const source = { destroyed: false, destroy: () => (source.destroyed = true) };
    Object.assign(elevations[1], { source });
    engine.applyMapPreferences({ ...PREFERENCES, terrainEnabled: false });
    assert.equal(engine.isTerrainEnabled(), false);
    assert.deepEqual(ground.layers.items, []);
    assert.equal(elevations[1].destroyed, true);
    assert.equal(source.destroyed, true);
  });

  it("records terrain on a MapView without building elevation", () => {
    const { engine, map } = makeEngine();
    const ground = (map as unknown as { ground: { layers: { items: unknown[] } } }).ground;
    // Success lets the Controls menu write the preference that swaps in a scene.
    assert.equal(engine.setBuiltInControlVisible("terrain", true), true);
    assert.equal(engine.isTerrainEnabled(), true);
    assert.deepEqual(ground.layers.items, []);
  });

  it("extrudes polygons in a scene and passes their elevation info", () => {
    const { engine, created } = makeSceneEngine();
    engine.syncLayers([
      {
        ...SQUARE,
        style: { ...DEFAULT_LAYER_STYLE, extrusionEnabled: true, extrusionBase: 3 },
      },
    ]);
    const polygon = created.find((l) => l.props.geometryType === "polygon");
    const renderer = polygon?.props.renderer as {
      symbol: { type: string };
      visualVariables: unknown[];
    };
    assert.equal(renderer.symbol.type, "polygon-3d");
    assert.equal(renderer.visualVariables.length, 1);
    assert.deepEqual(polygon?.props.elevationInfo, { mode: "relative-to-ground", offset: 3 });
  });

  it("hosts the globe toggle only with a projection callback, and the scale bar in 3D", () => {
    const { document } = parseHTML("<html><body></body></html>");
    const previous = globalThis.document;
    (globalThis as { document: unknown }).document = document;
    try {
      const toggles: string[] = [];
      const { engine, widgets, uiAdds } = makeSceneEngine("global", {
        onProjectionToggle: (projection) => toggles.push(projection),
      });
      assert.deepEqual(
        widgets.map((w) => w.kind),
        ["Fullscreen", "Compass"],
      );
      // The 2D map's scale bar measures a scene at its centre too.
      assert.ok(
        uiAdds.some((entry) =>
          /maplibregl-ctrl-scale/.test(String((entry.component as HTMLElement).className)),
        ),
      );
      assert.equal(engine.setBuiltInControlVisible("scale", false), true);
      assert.equal(engine.setBuiltInControlVisible("scale", true), true);
      const globe = uiAdds.find(
        (entry) => entry.component instanceof document.defaultView!.HTMLElement,
      )?.component as HTMLElement | undefined;
      const button = globe?.querySelector("button");
      assert.ok(button?.classList.contains("maplibregl-ctrl-globe-enabled"));
      button?.dispatchEvent(new document.defaultView!.Event("click"));
      assert.deepEqual(toggles, ["mercator"]);
      // The button repaints before the rebuilt view exists.
      assert.ok(button?.classList.contains("maplibregl-ctrl-globe"));
      assert.equal(button?.getAttribute("aria-label"), "Enable globe");
      assert.equal(engine.setBuiltInControlVisible("globe", false), true);
      assert.ok(!uiAdds.some((entry) => entry.component === globe));
      // Without a callback nothing could rebuild the view, so there is no toggle.
      assert.equal(makeSceneEngine().engine.setBuiltInControlVisible("globe", true), false);
    } finally {
      (globalThis as { document: unknown }).document = previous;
    }
  });
});

describe("ArcgisEngine native style plans", () => {
  it("hands heatmaps, clusters and elevated selections to the SDK", () => {
    const { engine, created, rawView } = makeEngine();
    const base = geojsonLayer({
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "high",
            properties: {},
            geometry: { type: "Point", coordinates: [10, 20, 100] },
          },
        ],
      },
    });
    engine.syncLayers([{ ...base, style: { ...base.style, pointRenderer: "heatmap" } }]);
    assert.equal((created.at(-1)!.props.renderer as { type: string }).type, "heatmap");
    assert.ok(
      (created.at(-1)!.props.fields as { name: string }[]).some(
        (field) => field.name === "gl__weight",
      ),
    );
    engine.syncLayers([{ ...base, style: { ...base.style, pointRenderer: "cluster" } }]);
    assert.equal((created.at(-1)!.props.featureReduction as { type: string }).type, "cluster");
    rawView.type = "3d";
    const elevated = {
      ...base,
      style: {
        ...base.style,
        elevation3dEnabled: true,
        elevation3dVerticalScale: 2,
        elevation3dOffset: 30,
      },
    };
    engine.syncLayers([elevated]);
    assert.equal(created.at(-1)!.props.hasZ, true);
    engine.highlightFeature(elevated, "high");
    const highlight = created.at(-1)!;
    assert.deepEqual(highlight.props.elevationInfo, { mode: "absolute-height" });
    const graphic = (
      highlight.props.graphics as { props?: unknown; geometry: { z: number; hasZ: boolean } }[]
    )[0];
    assert.equal(graphic.geometry.z, 230);
    assert.equal(graphic.geometry.hasZ, true);
    const flat = { ...base, style: { ...base.style, elevation3dEnabled: false } };
    engine.syncLayers([flat]);
    engine.highlightFeature(flat, "high");
    assert.deepEqual(created.at(-1)!.props.elevationInfo, { mode: "on-the-ground" });
    engine.destroy();
  });
});

it("identifies adapted controls when no native SDK layer is present and clears them on teardown", async () => {
  const { setArcgisControlPicker } = await import("../packages/map/src/arcgis-control-adapters");
  const { engine } = makeEngine();
  const feature = {
    layerId: "query",
    featureId: "12",
    properties: { NAME: "station" },
    geometry: null,
  };
  setArcgisControlPicker(engine.getView()!, (_point, layerId) =>
    !layerId || layerId === "query" ? [feature] : [],
  );
  assert.deepEqual(await engine.identifyFeaturesAt({ x: 1, y: 2 }, "query"), [feature]);
  assert.deepEqual(await engine.identifyFeaturesAt({ x: 1, y: 2 }, "other"), []);
  engine.destroy();
  assert.deepEqual(await engine.identifyFeaturesAt({ x: 1, y: 2 }, "query"), []);
});

it("commits native visibility before an unrelated store sync can overwrite the toggle", () => {
  let layer = SQUARE;
  const changes: boolean[] = [];
  const { engine, created } = makeEngine({
    onLayerVisibilityChange: (_id, visible) => {
      changes.push(visible);
      layer = { ...layer, visible };
      engine.syncLayers([layer]);
    },
  });
  engine.syncLayers([layer]);
  const native = created.find((item) => item.kind === "geojson")!;
  native.visible = false;
  // No asynchronous watcher flush between the user toggle and another update.
  engine.syncLayers([{ ...layer, opacity: 0.4 }]);
  assert.equal(native.visible, false);
  assert.deepEqual(changes, [false]);
  engine.destroy();
});

it("refreshes Zarr time slices without replacing the native layer", () => {
  const { engine, sdk, created } = makeEngine();
  let refreshes = 0;
  sdk.layers.BaseTileLayer = {
    createSubclass(definition: Record<string, unknown>) {
      class Native extends sdk.layers.WebTileLayer {
        refresh() {
          refreshes++;
        }
      }
      Object.assign(Native.prototype, definition);
      return Native;
    },
  } as unknown as ArcgisSdk["layers"]["BaseTileLayer"];
  const layer = geojsonLayer({
    type: "zarr",
    geojson: undefined,
    source: { url: "https://example.test/data.zarr", variable: "air", selector: { time: 0 } },
  });
  engine.syncLayers([layer]);
  const native = created.at(-1)!;
  assert.equal(refreshes, 0);
  const next = { ...layer, source: { ...layer.source, selector: { time: 1 } } };
  engine.syncLayers([next]);
  assert.equal(created.at(-1), native);
  assert.equal(native.destroyed, false);
  assert.equal(refreshes, 1);
  engine.syncLayers([next]);
  assert.equal(refreshes, 1, "unchanged selectors do not refresh");
  engine.syncLayers([{ ...next, source: { ...next.source, variable: "other" } }]);
  assert.equal(native.destroyed, true, "changing the variable rebuilds the grid");
  engine.destroy();
});

describe("ArcGIS custom terrain ownership", () => {
  function terrainHarness() {
    const { engine } = makeEngine();
    type Registration = Awaited<
      ReturnType<typeof import("../packages/map/src/cog-dem-source").registerCogDemSource>
    >;
    const pending = new Map<
      string,
      {
        resolve: (registration: Registration) => void;
        reject: (error: Error) => void;
      }
    >();
    (
      engine as unknown as {
        openCogDem: (source: string) => Promise<Registration>;
      }
    ).openCogDem = (source) =>
      new Promise((resolve, reject) => {
        pending.set(source, { resolve, reject });
      });
    const registration = (): Registration & { readonly disposals: number } => {
      let disposals = 0;
      return {
        tiles: ["unused"],
        renderTile: async () => new Uint8ClampedArray(256 * 256 * 4),
        dispose: () => {
          disposals++;
        },
        get disposals() {
          return disposals;
        },
      };
    };
    return { engine, pending, registration };
  }

  it("keeps the newest source and disposes a superseded pending source", async () => {
    const { engine, pending, registration } = terrainHarness();
    const first = engine.setTerrainCogSource("first");
    const second = engine.setTerrainCogSource("second");
    const old = registration(),
      latest = registration();
    pending.get("second")!.resolve(latest);
    assert.equal(await second, true);
    pending.get("first")!.resolve(old);
    assert.equal(await first, false);
    assert.equal(engine.getTerrainCogSource(), "second");
    assert.equal(old.disposals, 1);
    assert.equal(latest.disposals, 0);
    engine.destroy();
    assert.equal(latest.disposals, 1);
  });

  it("preserves working terrain after a failed replacement and disposes on clear", async () => {
    const { engine, pending, registration } = terrainHarness();
    const first = engine.setTerrainCogSource("working");
    const working = registration();
    pending.get("working")!.resolve(working);
    await first;
    const failed = engine.setTerrainCogSource("offline");
    pending.get("offline")!.reject(new Error("Network unavailable"));
    await assert.rejects(failed, /Network unavailable/);
    assert.equal(engine.getTerrainCogSource(), "working");
    assert.equal(working.disposals, 0);
    assert.equal(await engine.setTerrainCogSource(null), true);
    assert.equal(engine.hasCustomTerrainSource(), false);
    assert.equal(working.disposals, 1);
    engine.destroy();
    assert.equal(working.disposals, 1);
  });

  it("disposes a registration that completes after the view is destroyed", async () => {
    const { engine, pending, registration } = terrainHarness();
    const loading = engine.setTerrainCogSource("late");
    engine.destroy();
    const late = registration();
    pending.get("late")!.resolve(late);
    assert.equal(await loading, false);
    assert.equal(late.disposals, 1);
  });
});

describe("ArcGIS archive interceptor ownership", () => {
  const archive = () =>
    geojsonLayer({
      geojson: undefined,
      type: "pmtiles",
      source: {
        url: "https://example.test/archive.pmtiles",
        sourceLayers: ["buildings"],
        type: "vector",
      },
    });
  it("replaces interceptors on restyle and removes them with the layer", () => {
    const { engine, sdk, created } = makeEngine();
    const layer = archive();
    engine.syncLayers([layer]);
    assert.equal(sdk.config.request.interceptors.length, 1);
    const old = sdk.config.request.interceptors[0];
    const native = created.at(-1)!;
    engine.syncLayers([{ ...layer, style: { ...layer.style, fillColor: "#ff0000" } }]);
    assert.equal(sdk.config.request.interceptors.length, 1);
    assert.notEqual(sdk.config.request.interceptors[0], old);
    assert.equal(native.destroyed, true);
    engine.syncLayers([]);
    assert.equal(sdk.config.request.interceptors.length, 0);
    engine.destroy();
  });
  it("cleans up the interceptor when adding a constructed layer fails", () => {
    const { engine, sdk, map, created } = makeEngine();
    map.add = () => {
      throw new Error("SDK add failed");
    };
    engine.syncLayers([archive()]);
    assert.equal(sdk.config.request.interceptors.length, 0);
    assert.equal(created.at(-1)!.destroyed, true);
    assert.ok(engine.getRenderStatus().errors.some((error) => error.includes("SDK add failed")));
    engine.destroy();
  });
});

it("hosts DOM controls with instant jumps, navigation events and complete cleanup", () => {
  const { document, HTMLElement } = parseHTML("<html><body></body></html>").window;
  const previous = { document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  Object.assign(globalThis, { document, HTMLElement });
  const { engine, rawView, goTo, uiAdds, fireWatchers, fireViewEvent } = makeEngine();
  rawView.container = document.body;
  const builtInCount = uiAdds.length;
  let facade!: MapLibreMap;
  let removed = 0;
  const control = {
    onAdd(map: MapLibreMap) {
      facade = map;
      return document.createElement("div");
    },
    onRemove() {
      removed++;
    },
  };
  try {
    assert.equal(engine.addControl(control, "bottom-right"), true);
    assert.equal(engine.addControl(control, "bottom-right"), true);
    assert.equal(uiAdds.length, builtInCount + 1);
    assert.equal(uiAdds.at(-1)!.position, "bottom-right");
    assert.ok(
      (uiAdds.at(-1)!.component as HTMLElement).classList.contains("maplibregl-ctrl-bottom-right"),
    );
    assert.equal(facade.hasControl(control), true);
    assert.deepEqual(facade.unproject([3, 4]).toArray(), [3, 4]);
    rawView.toMap = () => null;
    assert.deepEqual(facade.unproject([3, 4]).toArray(), engine.readView().center);
    facade.jumpTo({ center: { lng: 3, lat: 4 }, zoom: 9 });
    assert.deepEqual(goTo.at(-1), {
      target: { center: [3, 4], zoom: 9, rotation: 0 },
      options: { animate: false },
    });
    facade.easeTo({ zoom: 10 });
    assert.equal((goTo.at(-1) as { options: { duration: number } }).options.duration, 500);
    const events: string[] = [];
    for (const event of ["movestart", "moveend", "idle", "remove"] as const)
      facade.on(event, () => events.push(event));
    rawView.stationary = false;
    fireWatchers();
    rawView.stationary = true;
    fireWatchers();
    assert.deepEqual(events, ["movestart", "moveend", "idle"]);
    // Camera frames and pointer events reach the facade as MapLibre's.
    const live: string[] = [];
    let clicked: number[] = [];
    facade.on("move", () => live.push("move"));
    facade.on("zoom", () => live.push("zoom"));
    facade.on("click", (event: { lngLat: { toArray(): number[] } }) => {
      clicked = event.lngLat.toArray();
    });
    rawView.toMap = (p: { x: number; y: number }) => ({ longitude: p.x, latitude: p.y }) as never;
    rawView.zoom = 11;
    fireWatchers();
    assert.ok(live.includes("move") && live.includes("zoom"));
    // The fake SDK re-runs every watcher, so the stationary one fired again.
    events.splice(3);
    fireViewEvent("click", { x: 5, y: 6 });
    assert.deepEqual(clicked, [5, 6]);
    // A box-drawing control calls `preventDefault` on mousedown, as on MapLibre.
    let prevented = 0;
    facade.on("mousedown", (event: { preventDefault(): void }) => event.preventDefault());
    fireViewEvent("pointer-down", { x: 1, y: 2, native: { preventDefault: () => prevented++ } });
    assert.equal(prevented, 1);
    engine.removeControl(control);
    assert.equal(facade.hasControl(control), false);
    assert.equal(removed, 1);
    assert.equal(uiAdds.length, builtInCount);
    let failedCleanup = 0;
    const broken = {
      onAdd(): HTMLElement {
        throw new Error("Control initialization failed");
      },
      onRemove() {
        failedCleanup++;
      },
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(engine.addControl(broken), false);
      assert.equal(failedCleanup, 1);
      assert.equal(facade.hasControl(broken), false);
      assert.equal(uiAdds.length, builtInCount);
    } finally {
      console.warn = warn;
    }
    engine.addControl(control);
    engine.destroy();
    assert.equal(removed, 2);
    assert.equal(uiAdds.length, builtInCount);
    assert.deepEqual(events, ["movestart", "moveend", "idle", "remove"]);
    fireWatchers();
    assert.equal(events.length, 4, "destroy removes the SDK event subscriptions");
  } finally {
    engine.destroy();
    Object.assign(globalThis, previous);
  }
});
