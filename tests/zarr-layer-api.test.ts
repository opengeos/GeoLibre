import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  getExternalNativePaintBridge,
  pluginOwnsPaint,
  createProjectLayerSerializationCache,
  parseProject,
  projectFromStore,
  serializeProject,
  serializeProjectWithLayerCache,
  useAppStore,
} from "@geolibre/core";
import { zarrRequestHeaders } from "@geolibre/map/zarr-source";
import {
  __setComponentsModuleLoaderForTests,
  addCloudNetcdfLayer,
  addZarrRasterLayer,
  queryZarrLayer,
  restoreZarrLayers,
  setZarrLayerSelector,
  type ComponentsModules,
} from "../packages/plugins/src/plugins/maplibre-components.ts";
import { teardownZarrControl } from "../packages/plugins/src/plugins/components/zarr";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";
import {
  __resetIcechunkRepositoriesForTests,
  repositoryKey,
  shareRepositoryOpen,
  type ZarrKeyReader,
} from "../packages/plugins/src/plugins/stac-icechunk";

// `addZarrLayer` lets a plugin render a Zarr store through GeoLibre's own
// @carbonplan/zarr-layer instance instead of bundling a second copy and adding a
// raw MapLibre custom layer whose paint the Style panel cannot reach
// (opengeos/GeoLibre#1445). These tests drive the real code path with a stand-in
// for maplibre-gl-components' ZarrLayerControl.

interface StubAddOptions {
  store?: ZarrKeyReader;
  selector?: Record<string, number | string>;
  clim?: [number, number];
  colormap?: string[];
  opacity?: number;
  crs?: string;
  proj4?: string;
  bounds?: [number, number, number, number];
  spatialDimensions?: { lat?: string; lon?: string };
  zarrVersion?: 2 | 3;
  transformRequest?: (url: string) => { url: string; headers?: Record<string, string> };
}

// What the stub control reports as the spatial reference it *resolved*, standing
// in for the real control's panel fields / store-metadata detection. Deliberately
// different from anything a test requests, so an assertion can tell "mirrored
// from the renderer's reported state" apart from "copied from the request".
const RESOLVED_SPATIAL_REFERENCE = {
  crs: "EPSG:3031",
  proj4: "+proj=stere +lat_0=-90 +lat_ts=-71 +datum=WGS84 +units=m +no_defs",
  bounds: [-3315363.2, -3316901.5, 3316909.4, 3315371.1] as [number, number, number, number],
};

const addCalls: { url?: string; variable?: string; options?: StubAddOptions }[] = [];
const metadataMinimumZooms: (number | undefined)[] = [];
const opacityCalls: { layerId: string; opacity: number }[] = [];
const visibilityCalls: { layerId: string; visible: boolean; opacity?: number }[] = [];
const selectorCalls: Record<string, number | string>[] = [];
const queryCalls: { geometry: unknown; selector?: unknown; options?: unknown }[] = [];
let failNextAdd: string | null = null;
// Runs as the stub's addLayer starts, i.e. after the caller's awaits and while
// the control is loading the store.
let beforeNextAdd: (() => void) | null = null;

// What the stub renderer answers a query with: values plus the store's own
// spatial axis names, whose coordinates are in the source CRS (see the
// renderer's QueryResult contract).
const QUERY_RESULT = {
  sst: [12.5],
  dimensions: ["y", "x"],
  coordinates: { y: [1234567.5], x: [-987654.5] },
};

let lastStubControl: ZarrLayerControlStub | null = null;
const stubControl = () => lastStubControl;

class ZarrLayerControlStub {
  constructor() {
    lastStubControl = this;
  }

  private handlers = new Map<string, Set<(event: unknown) => void>>();
  private layers: {
    id: string;
    url: string;
    variable: string;
    colormap: string[];
    clim: [number, number];
    opacity: number;
    selector?: Record<string, number | string>;
    crs?: string;
    proj4?: string;
    bounds?: [number, number, number, number];
  }[] = [];
  private instances = new Map<
    string,
    {
      minZoom?: number;
      setSelector: (s: never) => Promise<void>;
      queryData: (
        geometry: unknown,
        selector?: unknown,
        options?: unknown,
      ) => Promise<typeof QUERY_RESULT>;
    }
  >();
  private counter = 0;

  on(event: string, handler: (event: unknown) => void) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
  }

  off(event: string, handler: (event: unknown) => void) {
    this.handlers.get(event)?.delete(handler);
  }

  hide() {}

  async addLayer(url?: string, variable?: string, options?: StubAddOptions) {
    addCalls.push({ url, variable, options });
    const hook = beforeNextAdd;
    beforeNextAdd = null;
    hook?.();
    if (failNextAdd) {
      const error = failNextAdd;
      failNextAdd = null;
      this.emit("error", { error, state: { layers: this.layers } });
      return;
    }
    const id = `zarr-layer-${this.counter++}`;
    this.layers.push({
      id,
      url: url ?? "",
      variable: variable ?? "",
      colormap: options?.colormap ?? ["#000000"],
      clim: options?.clim ?? [0, 1],
      opacity: options?.opacity ?? 1,
      selector: options?.selector,
      // The real control reports the spatial reference it resolved, which is not
      // necessarily what the caller asked for: the panel's CRS fields or the
      // store's own metadata can supply it. Always report the fixture so the
      // mirroring is provably read from here.
      ...RESOLVED_SPATIAL_REFERENCE,
    });
    this.instances.set(id, {
      setSelector: async (selector) => {
        selectorCalls.push(selector as Record<string, number | string>);
      },
      queryData: async (geometry, selector, options) => {
        queryCalls.push({ geometry, selector, options });
        return QUERY_RESULT;
      },
    });
    this.emit("layeradd", { url, layerId: id, state: { layers: this.layers } });
    metadataMinimumZooms.push(this.instances.get(id)?.minZoom);
  }

  getLayersMap() {
    return this.instances;
  }

  setLayerOpacity(layerId: string, opacity: number) {
    opacityCalls.push({ layerId, opacity });
  }

  setLayerVisibility(layerId: string, visible: boolean, opacity?: number) {
    visibilityCalls.push({ layerId, visible, opacity });
  }

  removeLayer(id?: string) {
    if (id) this.instances.delete(id);
  }

  private emit(event: string, payload: unknown) {
    for (const handler of this.handlers.get(event) ?? []) handler(payload);
  }
}

const fakeComponentsModule = {
  ZarrLayerControl: ZarrLayerControlStub,
} as unknown as NonNullable<ComponentsModules[0]>;

function installStubModule(): void {
  __setComponentsModuleLoaderForTests(
    (): Promise<ComponentsModules> => Promise.resolve([fakeComponentsModule, null]),
  );
}

const app = {
  addMapControl: () => true,
  removeMapControl: () => {},
  getMap: () => null,
} as unknown as GeoLibreAppAPI;

afterEach(() => {
  useAppStore.setState({ layers: [] });
  __resetIcechunkRepositoriesForTests();
});

describe("addZarrRasterLayer", () => {
  it("retains a regional minimum zoom before the first restored metadata fetch", async () => {
    installStubModule();
    metadataMinimumZooms.length = 0;
    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/regional.zarr",
      variable: "air",
      minZoom: 4.95,
    });
    assert.equal(metadataMinimumZooms.at(-1), 4.95, "the first add is guarded");
    const saved = parseProject(serializeProject(projectFromStore(useAppStore.getState())));
    const layer = saved.layers.find((entry) => entry.id === id)!;
    assert.equal(
      layer.source.minZoom,
      4.95,
      "the applied threshold survives project serialization",
    );
    useAppStore.setState({ layers: [] });
    useAppStore.setState({ layers: saved.layers });
    const addsBeforeRestore = addCalls.length;
    await restoreZarrLayers(app);
    assert.equal(addCalls.length, addsBeforeRestore + 1, "the project layer was reopened");
    assert.equal(metadataMinimumZooms.at(-1), 4.95, "restore guards the first metadata fetch too");
    assert.equal(useAppStore.getState().layers[0].source.minZoom, 4.95);
  });

  it("forwards CRS, colormap, and selector to the renderer and mirrors the layer", async () => {
    installStubModule();
    addCalls.length = 0;

    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/senorge.zarr",
      name: "seNorge tmax",
      variable: "tmax",
      selector: { time: 3 },
      clim: [-30, 30],
      // The public option takes a named GeoLibre ramp; the control needs the
      // resolved hex stops.
      colormap: "viridis",
      opacity: 0.6,
      crs: "EPSG:32633",
      proj4: "+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs",
      headers: { authorization: "Bearer token" },
    });

    const call = addCalls.at(-1);
    assert.equal(call?.url, "https://example.org/senorge.zarr");
    assert.equal(call?.variable, "tmax");
    assert.equal(call?.options?.crs, "EPSG:32633");
    assert.match(call?.options?.proj4 ?? "", /\+proj=utm \+zone=33/);
    assert.deepEqual(call?.options?.selector, { time: 3 });
    assert.deepEqual(call?.options?.clim, [-30, 30]);
    assert.equal(call?.options?.opacity, 0.6);
    assert.ok(
      (call?.options?.colormap?.length ?? 0) > 1,
      "expected the named ramp to be resolved to hex stops",
    );
    assert.ok(call?.options?.colormap?.every((color) => /^#[0-9a-f]{6}$/i.test(color)));
    // Authenticated stores travel as a transformRequest, the only auth hook the
    // renderer exposes.
    assert.deepEqual(
      call?.options?.transformRequest?.("https://example.org/senorge.zarr/.zmetadata"),
      {
        url: "https://example.org/senorge.zarr/.zmetadata",
        headers: { authorization: "Bearer token" },
      },
    );

    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.ok(layer, "expected the Zarr layer to be mirrored into the store");
    assert.equal(layer.name, "seNorge tmax");
    assert.equal(layer.type, "zarr");
    // Mirrored from what the renderer reported, not from the request: the
    // control resolves the reference (panel fields, or the store's own
    // metadata), so the request's own EPSG:32633 must not be what lands here.
    assert.equal(layer.metadata.crs, RESOLVED_SPATIAL_REFERENCE.crs);
    assert.equal(layer.metadata.proj4, RESOLVED_SPATIAL_REFERENCE.proj4);
    assert.equal(layer.source.crs, RESOLVED_SPATIAL_REFERENCE.crs);
    assert.equal(layer.source.proj4, RESOLVED_SPATIAL_REFERENCE.proj4);
    assert.deepEqual(layer.source.bounds, RESOLVED_SPATIAL_REFERENCE.bounds);
    // The renderer owns the pixels: no MapLibre paint editors, opacity bridged.
    assert.equal(pluginOwnsPaint(layer), true);
    assert.ok(getExternalNativePaintBridge(id)?.setOpacity);
  });

  it("goes beneath the layer it is given, or names a layer of the basemap for the map", async () => {
    installStubModule();
    const { addGeoJsonLayer } = useAppStore.getState();
    const empty = { type: "FeatureCollection" as const, features: [] };
    const roads = addGeoJsonLayer("Roads", empty);
    const towns = addGeoJsonLayer("Towns", empty);

    const colors = await addZarrRasterLayer(app, {
      url: "https://example.org/climate.zarr",
      variable: "tmax",
      beforeLayerId: towns,
    });
    const { layers } = useAppStore.getState();
    assert.deepEqual(
      layers.map((layer) => layer.id),
      [roads, colors, towns],
    );
    assert.equal(layers[1].beforeId, undefined, "its place in the list says it all");

    const below = await addZarrRasterLayer(app, {
      url: "https://example.org/climate.zarr",
      variable: "tmin",
      beforeLayerId: "basemap-labels",
    });
    const top = useAppStore.getState().layers.at(-1);
    assert.equal(top?.id, below);
    assert.equal(top?.beforeId, "basemap-labels");

    // Inserting below a non-first member of a group keeps the new layer
    // directly beneath it inside the same group rather than pushing it above.
    const { addLayerGroup } = useAppStore.getState();
    const groupedA = addGeoJsonLayer("Grouped A", empty);
    const groupedB = addGeoJsonLayer("Grouped B", empty);
    const groupId = addLayerGroup("Climate", [groupedA, groupedB]);

    const insideGroup = await addZarrRasterLayer(app, {
      url: "https://example.org/climate.zarr",
      variable: "precip",
      beforeLayerId: groupedB,
    });
    const groupedLayers = useAppStore
      .getState()
      .layers.filter((layer) => layer.groupId === groupId);
    assert.deepEqual(
      groupedLayers.map((layer) => layer.id),
      [groupedA, insideGroup, groupedB],
    );
    const inserted = groupedLayers.find((layer) => layer.id === insideGroup);
    assert.equal(inserted?.groupId, groupId);
    assert.equal(inserted?.beforeId, undefined);
  });

  it("records a spatial reference the control resolved without being asked", async () => {
    // The panel's CRS fields and the store's own metadata both reach the layer
    // this way, so a caller that passes no CRS still gets the placement recorded.
    installStubModule();

    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/antarctic_era5.zarr",
      variable: "wind_speed",
    });

    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.equal(layer?.source.crs, RESOLVED_SPATIAL_REFERENCE.crs);
    assert.equal(layer?.metadata.proj4, RESOLVED_SPATIAL_REFERENCE.proj4);
    assert.deepEqual(layer?.source.bounds, RESOLVED_SPATIAL_REFERENCE.bounds);
  });

  it("bridges opacity and visibility to the control's setters", async () => {
    installStubModule();
    opacityCalls.length = 0;
    visibilityCalls.length = 0;

    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/climate.zarr",
      variable: "climate",
    });
    const bridge = getExternalNativePaintBridge(id);

    bridge?.setOpacity?.(0.25);
    assert.deepEqual(opacityCalls.at(-1), { layerId: id, opacity: 0.25 });

    // Hiding a custom layer is expressed as opacity 0, so the stored opacity has
    // to travel with the visibility call or re-showing would jump back to 1.
    useAppStore.setState({
      layers: useAppStore
        .getState()
        .layers.map((layer) => (layer.id === id ? { ...layer, opacity: 0.25 } : layer)),
    });
    bridge?.setVisibility?.(false);
    assert.deepEqual(visibilityCalls.at(-1), { layerId: id, visible: false, opacity: 0.25 });
  });

  it("re-attaches a live ZarrLayer on basemap style swap without re-running onAdd", async () => {
    let onAddCalls = 0;
    let invalidateCalls = 0;
    const mapLayers = new Map<string, { id: string; type: string }>([
      ["overlay-above", { id: "overlay-above", type: "line" }],
    ]);
    const addedCalls: { id: string; beforeId?: string }[] = [];
    const fakeMap = {
      getLayer: (layerId: string) => mapLayers.get(layerId),
      addLayer: (
        layer: { id: string; type: string; onAdd?: (m: unknown, gl: unknown) => void },
        beforeId?: string,
      ) => {
        mapLayers.set(layer.id, { id: layer.id, type: layer.type });
        addedCalls.push({ id: layer.id, beforeId });
        layer.onAdd?.(fakeMap, {});
      },
      triggerRepaint: () => {},
    };
    const appWithMap = {
      ...app,
      getMap: () => fakeMap,
    } as unknown as GeoLibreAppAPI;

    class FakeZarrCustomLayer {
      id: string;
      type = "custom" as const;
      map: unknown;
      initPromise: Promise<void>;
      isRemoved = false;
      constructor(layerId: string) {
        this.id = layerId;
        this.map = fakeMap;
        this.initPromise = Promise.resolve();
      }
      onAdd() {
        onAddCalls += 1;
      }
      invalidate() {
        invalidateCalls += 1;
      }
    }

    let createdInstance: FakeZarrCustomLayer | null = null;
    class ReattachControlStub extends ZarrLayerControlStub {
      override async addLayer(url?: string, variable?: string, options?: StubAddOptions) {
        await super.addLayer(url, variable, options);
        const layers = super.getLayersMap();
        const lastId = [...layers.keys()].at(-1)!;
        createdInstance = new FakeZarrCustomLayer(lastId);
        layers.set(lastId, createdInstance as never);
      }
    }

    teardownZarrControl(appWithMap);
    __setComponentsModuleLoaderForTests(
      (): Promise<ComponentsModules> =>
        Promise.resolve([
          { ZarrLayerControl: ReattachControlStub } as unknown as NonNullable<ComponentsModules[0]>,
          null,
        ]),
    );
    try {
      const zarrId = await addZarrRasterLayer(appWithMap, {
        url: "https://example.org/climate.zarr",
        variable: "climate",
      });
      assert.ok(createdInstance, "expected custom layer instance to be registered");
      const bridge = getExternalNativePaintBridge(zarrId);
      assert.ok(bridge?.restore, "expected Zarr paint bridge to expose restore()");

      // Layer is absent from fakeMap (as after setStyle({ diff: false })).
      assert.equal(fakeMap.getLayer(zarrId), undefined);
      bridge.restore("overlay-above");

      assert.ok(fakeMap.getLayer(zarrId), "expected ZarrLayer to be re-attached to the map");
      assert.deepEqual(addedCalls, [{ id: zarrId, beforeId: "overlay-above" }]);
      assert.equal(onAddCalls, 0, "must not re-run onAdd on an already-initialized ZarrLayer");
      assert.equal(invalidateCalls, 1, "expected invalidate() to mark tiles dirty after reattach");
      assert.equal(
        Object.prototype.hasOwnProperty.call(createdInstance, "onAdd"),
        false,
        "must not leave an own no-op onAdd shadowing the prototype",
      );

      // Calling restore when already present is a no-op.
      bridge.restore("overlay-above");
      assert.equal(addedCalls.length, 1);

      // Second style swap with a missing beforeId falls back to appending on top.
      mapLayers.delete(zarrId);
      bridge.restore("missing-before-id");
      assert.equal(onAddCalls, 0);
      assert.deepEqual(addedCalls.at(-1), { id: zarrId, beforeId: undefined });
    } finally {
      teardownZarrControl(appWithMap);
      installStubModule();
    }
  });

  it("rejects with an actionable message when the variable is missing", async () => {
    installStubModule();
    await assert.rejects(
      addZarrRasterLayer(app, { url: "https://example.org/climate.zarr", variable: "  " }),
      /variable/i,
    );
  });

  it("rejects with an actionable message when the URL is missing", async () => {
    installStubModule();
    await assert.rejects(addZarrRasterLayer(app, { url: "  ", variable: "climate" }), /URL/i);
  });

  it("serializes overlapping adds so each caller gets its own layer id", async () => {
    // The control's url/variable live in one shared state slot and its
    // "layeradd" event carries no correlation id, so concurrent adds must not
    // observe each other's events.
    installStubModule();

    const [first, second] = await Promise.all([
      addZarrRasterLayer(app, { url: "https://example.org/a.zarr", variable: "a", name: "A" }),
      addZarrRasterLayer(app, { url: "https://example.org/b.zarr", variable: "b", name: "B" }),
    ]);

    assert.notEqual(first, second);
    const layers = useAppStore.getState().layers;
    assert.equal(layers.find((layer) => layer.id === first)?.name, "A");
    assert.equal(layers.find((layer) => layer.id === second)?.name, "B");
  });

  it("rejects with the renderer's error when the store cannot be read", async () => {
    installStubModule();
    failNextAdd = "Failed to load Zarr: 403";
    await assert.rejects(
      addZarrRasterLayer(app, { url: "https://example.org/private.zarr", variable: "t" }),
      /403/,
    );
  });
});

describe("addZarrRasterLayer with an Icechunk repository (#3831)", () => {
  it("opens the repository on main and records a branch-qualified, saveable URL", async () => {
    installStubModule();
    const reader: ZarrKeyReader = { get: async () => undefined };
    await shareRepositoryOpen(
      repositoryKey("https://example.org/precip.icechunk/", "main"),
      async () => reader,
    );
    addCalls.length = 0;

    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/precip.icechunk/",
      name: "Precipitation",
      variable: "precip",
      icechunk: {},
      selector: { t: 0 },
    });

    const expectedUrl = "https://example.org/precip.icechunk/#icechunk=main";
    assert.equal(addCalls.at(-1)?.url, expectedUrl);
    assert.equal(addCalls.at(-1)?.options?.store, reader);
    const layer = useAppStore.getState().layers.find((entry) => entry.id === id);
    assert.equal(layer?.source.url, expectedUrl);

    // The saved form reopens the same repository through the restore path.
    const saved = parseProject(serializeProject(projectFromStore(useAppStore.getState())));
    assert.equal(saved.layers.find((entry) => entry.id === id)?.source.url, expectedUrl);
  });

  it("reads the named branch, so two branches are two layers", async () => {
    installStubModule();
    const main: ZarrKeyReader = { get: async () => undefined };
    const dev: ZarrKeyReader = { get: async () => undefined };
    await shareRepositoryOpen(repositoryKey("https://example.org/repo", "main"), async () => main);
    await shareRepositoryOpen(repositoryKey("https://example.org/repo", "dev"), async () => dev);
    addCalls.length = 0;

    await addZarrRasterLayer(app, {
      url: "https://example.org/repo",
      variable: "t",
      icechunk: { branch: "main" },
    });
    await addZarrRasterLayer(app, {
      url: "https://example.org/repo",
      variable: "t",
      icechunk: { branch: "dev" },
    });

    assert.equal(addCalls[0].options?.store, main);
    assert.equal(addCalls[1].options?.store, dev);
    assert.equal(addCalls[1].url, "https://example.org/repo#icechunk=dev");
  });

  it("keeps passing a plain store's trimmed URL to the renderer", async () => {
    installStubModule();
    addCalls.length = 0;
    await addZarrRasterLayer(app, { url: "  https://example.org/plain.zarr  ", variable: "t" });
    assert.equal(addCalls.at(-1)?.url, "https://example.org/plain.zarr");
  });

  it("reads the default branch for a null branch from an untyped plugin", async () => {
    installStubModule();
    const reader: ZarrKeyReader = { get: async () => undefined };
    await shareRepositoryOpen(
      repositoryKey("https://example.org/repo", "main"),
      async () => reader,
    );
    addCalls.length = 0;
    await addZarrRasterLayer(app, {
      url: "https://example.org/repo",
      variable: "t",
      icechunk: { branch: null as unknown as string },
    });
    assert.equal(addCalls.at(-1)?.url, "https://example.org/repo#icechunk=main");
    await assert.rejects(
      addZarrRasterLayer(app, {
        url: "https://example.org/repo",
        variable: "t",
        icechunk: { branch: 7 as unknown as string },
      }),
      /branch must be a string/,
    );
    await assert.rejects(
      addZarrRasterLayer(app, {
        url: "https://example.org/repo",
        variable: "t",
        icechunk: "dev" as unknown as { branch?: string },
      }),
      /must be an object/,
    );
    await assert.rejects(
      addZarrRasterLayer(app, {
        url: "https://example.org/repo",
        variable: "t",
        icechunk: "" as unknown as { branch?: string },
      }),
      /must be an object/,
    );
  });

  it("does not add a repository's layer to a project opened while it was queued", async () => {
    installStubModule();
    const reader: ZarrKeyReader = { get: async () => undefined };
    await shareRepositoryOpen(
      repositoryKey("https://example.org/queued", "main"),
      async () => reader,
    );
    addCalls.length = 0;
    // The first add holds the queue while it loads; the project changes meanwhile.
    beforeNextAdd = () => useAppStore.getState().newProject();
    const first = addZarrRasterLayer(app, { url: "https://example.org/first.zarr", variable: "a" });
    const second = addZarrRasterLayer(app, {
      url: "https://example.org/queued",
      variable: "t",
      icechunk: {},
    });
    await first.catch(() => undefined);
    await assert.rejects(second, /project changed/);
    assert.equal(addCalls.length, 1, "only the plain add reached the renderer");
  });

  it("names the repository when it cannot be opened", async () => {
    installStubModule();
    await shareRepositoryOpen(repositoryKey("https://example.org/broken", "main"), async () => {
      throw new Error("404 refs");
    }).catch(() => undefined);
    // The failed open was evicted, so seed a fresh failure for this add to meet.
    void shareRepositoryOpen(repositoryKey("https://example.org/broken", "main"), () =>
      Promise.reject(new Error("404 refs")),
    ).catch(() => undefined);
    const originalError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(
        addZarrRasterLayer(app, { url: "https://example.org/broken", variable: "t", icechunk: {} }),
        /https:\/\/example\.org\/broken could not be opened/,
      );
    } finally {
      console.error = originalError;
    }
  });

  it("takes the branch from a saved layer URL and refuses a conflicting one", async () => {
    installStubModule();
    const dev: ZarrKeyReader = { get: async () => undefined };
    await shareRepositoryOpen(repositoryKey("https://example.org/repo", "dev"), async () => dev);
    addCalls.length = 0;
    await addZarrRasterLayer(app, {
      url: "https://example.org/repo#icechunk=dev",
      variable: "t",
      icechunk: {},
    });
    assert.equal(addCalls.at(-1)?.options?.store, dev);
    assert.equal(addCalls.at(-1)?.url, "https://example.org/repo#icechunk=dev");
    await assert.rejects(
      addZarrRasterLayer(app, {
        url: "https://example.org/repo#icechunk=dev",
        variable: "t",
        icechunk: { branch: "main" },
      }),
      /names Icechunk branch "dev"/,
    );
  });

  it("does not add a repository's layer to a project opened while it was opening", async () => {
    installStubModule();
    let open!: (reader: ZarrKeyReader) => void;
    void shareRepositoryOpen(
      repositoryKey("https://example.org/slow", "main"),
      () => new Promise<ZarrKeyReader>((resolve) => (open = resolve)),
    );
    addCalls.length = 0;
    const adding = addZarrRasterLayer(app, {
      url: "https://example.org/slow",
      variable: "t",
      icechunk: {},
    });
    useAppStore.getState().newProject();
    open({ get: async () => undefined });
    await assert.rejects(adding, /project changed/);
    assert.equal(addCalls.length, 0);
    assert.equal(useAppStore.getState().layers.length, 0);
  });

  it("rejects an empty branch, request headers, and a non-HTTP URL before reading", async () => {
    installStubModule();
    addCalls.length = 0;
    await assert.rejects(
      addZarrRasterLayer(app, {
        url: "https://example.org/repo",
        variable: "t",
        icechunk: { branch: "  " },
      }),
      /branch/i,
    );
    await assert.rejects(
      addZarrRasterLayer(app, {
        url: "https://example.org/repo",
        variable: "t",
        icechunk: {},
        headers: { authorization: "Bearer token" },
      }),
      /headers/i,
    );
    await assert.rejects(
      addZarrRasterLayer(app, { url: "s3://bucket/repo", variable: "t", icechunk: {} }),
      /HTTP/,
    );
    assert.equal(addCalls.length, 0);
  });
});

describe("setZarrLayerSelector", () => {
  it("re-selects the dimensions in place and records them on the layer", async () => {
    installStubModule();
    selectorCalls.length = 0;

    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/climate.zarr",
      variable: "climate",
      selector: { month: 1 },
    });

    assert.equal(await setZarrLayerSelector(id, { month: 7 }), true);
    assert.deepEqual(selectorCalls.at(-1), { month: 7 });

    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.deepEqual(layer?.metadata.selector, { month: 7 });
    assert.deepEqual(layer?.source.selector, { month: 7 });
  });

  it("reports false for a layer the Zarr renderer does not own", async () => {
    installStubModule();
    assert.equal(await setZarrLayerSelector("not-a-zarr-layer", { month: 2 }), false);
  });
});

// The read counterpart: a plugin that renders through addZarrLayer has no handle
// on the renderer's layer instance, so click-to-value and region statistics have
// to reach `queryData` by layer id (opengeos/GeoLibre#1555).
describe("queryZarrLayer", () => {
  it("reads the clicked point through the renderer and returns its result", async () => {
    installStubModule();
    queryCalls.length = 0;

    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/oisst.zarr",
      variable: "sst",
      selector: { time: 0 },
    });

    const point = { type: "Point" as const, coordinates: [-30.5, 42.25] as [number, number] };
    const result = await queryZarrLayer(id, point);

    // Handed to the renderer untouched: it owns the reprojection into the
    // store's grid, so the WGS84 click must not be transformed on the way in.
    assert.deepEqual(queryCalls.at(-1)?.geometry, point);
    assert.equal(queryCalls.at(-1)?.selector, undefined);
    assert.deepEqual(result, QUERY_RESULT);
  });

  it("forwards a selector override, a polygon, and the abort signal", async () => {
    installStubModule();
    queryCalls.length = 0;
    selectorCalls.length = 0;

    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/oisst.zarr",
      variable: "sst",
      selector: { time: 0 },
    });

    const controller = new AbortController();
    const polygon = {
      type: "Polygon" as const,
      coordinates: [
        [
          [-31, 42],
          [-30, 42],
          [-30, 43],
          [-31, 43],
          [-31, 42],
        ],
      ],
    };
    await queryZarrLayer(id, polygon, { time: 12 }, { signal: controller.signal });

    const call = queryCalls.at(-1);
    assert.deepEqual(call?.geometry, polygon);
    // A region query on a slice other than the one on screen: the override must
    // reach the renderer without re-selecting the layer itself.
    assert.deepEqual(call?.selector, { time: 12 });
    assert.equal(
      (call?.options as { signal?: AbortSignal } | undefined)?.signal,
      controller.signal,
    );
    assert.deepEqual(selectorCalls.at(-1), undefined);
  });

  it("resolves null for a layer the Zarr renderer does not own", async () => {
    installStubModule();
    assert.equal(
      await queryZarrLayer("not-a-zarr-layer", { type: "Point", coordinates: [0, 0] }),
      null,
    );
  });
});

// Request headers authenticate a store (a bearer token, an API key), so they are
// credentials and must never reach a saved, autosaved, or shared project
// (opengeos/GeoLibre#2643). Every project write goes through projectFromStore.
const TOKEN = "Bearer secret-zarr-token";

describe("Zarr request headers stay out of project files", () => {
  it("keeps an ArcGIS-native add's headers in the session, not on the layer", async () => {
    const arcgisApp = {
      ...app,
      getMapRenderer: () => "arcgis",
    } as unknown as GeoLibreAppAPI;

    const id = await addZarrRasterLayer(arcgisApp, {
      url: "https://example.org/private.zarr",
      variable: "tmax",
      headers: { authorization: TOKEN },
    });

    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.ok(layer, "expected the native Zarr layer in the store");
    assert.equal(layer.source.headers, undefined);
    // The renderer still authenticates the live layer.
    assert.deepEqual(zarrRequestHeaders(layer), { authorization: TOKEN });
    const saved = serializeProject(projectFromStore(useAppStore.getState()));
    assert.equal(saved.includes("secret-zarr-token"), false);
  });

  it("remembers a MapLibre add's headers for the session without persisting them", async () => {
    installStubModule();
    const id = await addZarrRasterLayer(app, {
      url: "https://example.org/private.zarr",
      variable: "tmax",
      headers: { authorization: TOKEN },
    });

    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.ok(layer);
    assert.deepEqual(zarrRequestHeaders(layer), { authorization: TOKEN });
    const saved = serializeProject(projectFromStore(useAppStore.getState()));
    assert.equal(saved.includes("secret-zarr-token"), false);
  });

  it("strips headers a project saved before the fix still carries on source", () => {
    useAppStore.setState({
      layers: [
        {
          id: "legacy-zarr",
          name: "Legacy",
          type: "zarr",
          source: {
            url: "https://example.org/private.zarr",
            variable: "tmax",
            headers: { authorization: TOKEN },
          },
          visible: true,
          opacity: 1,
          style: {},
          metadata: {},
        } as never,
      ],
    });

    // Still readable for the live session...
    const live = useAppStore.getState().layers[0];
    assert.deepEqual(zarrRequestHeaders(live), { authorization: TOKEN });
    // ...but never written back out.
    const project = projectFromStore(useAppStore.getState());
    assert.equal(project.layers[0].source.headers, undefined);
    assert.equal(project.layers[0].source.variable, "tmax");
    assert.equal(serializeProject(project).includes("secret-zarr-token"), false);
    // A project serialized directly, not built from the store, is scrubbed too.
    const direct = serializeProject({ ...project, layers: useAppStore.getState().layers });
    assert.equal(direct.includes("secret-zarr-token"), false);
    assert.equal(
      serializeProjectWithLayerCache(
        { ...project, layers: useAppStore.getState().layers },
        useAppStore.getState().layers,
        createProjectLayerSerializationCache(),
      ).includes("secret-zarr-token"),
      false,
    );
  });
});

describe("addCloudNetcdfLayer", () => {
  it("rejects with the renderer's error when the store or variable fails to load", async () => {
    installStubModule();
    failNextAdd = "Variable 'missing' not found";

    await assert.rejects(
      addCloudNetcdfLayer(app, {
        url: "https://example.org/manifest.json",
        refs: {},
        variable: "missing",
      }),
      /Variable 'missing' not found/,
    );
    assert.equal(useAppStore.getState().layers.length, 0);
  });

  it("resolves and mirrors the layer when the add succeeds", async () => {
    installStubModule();

    await addCloudNetcdfLayer(app, {
      url: "https://example.org/manifest.json",
      refs: {},
      variable: "air",
      bounds: [-10, -5, 10, 5],
      headers: { authorization: TOKEN },
    });

    const layer = useAppStore.getState().layers.at(-1);
    assert.ok(layer);
    // Remembered for a renderer swap, never written to the layer record.
    assert.deepEqual(zarrRequestHeaders(layer), { authorization: TOKEN });
    assert.equal(layer.source.headers, undefined);
    assert.equal(layer?.source.variable, "air");
    assert.deepEqual(layer?.source.bounds, [-10, -5, 10, 5]);
  });

  it("sends an empty selector rather than none, so the control's default cannot leak in", async () => {
    // The control reads a missing selector as "use the panel's", which is the
    // CarbonPlan sample's `{ band, month }`: a local (time, lat, lon) file then
    // failed with "selector 'band', 'month' does not name a dimension".
    installStubModule();
    addCalls.length = 0;

    await addCloudNetcdfLayer(app, {
      url: "local:air-temperature.nc",
      refs: {},
      variable: "air",
    });

    assert.deepEqual(addCalls.at(-1)?.options?.selector, {});
  });

  it("forwards a kept time axis selector as given", async () => {
    installStubModule();
    addCalls.length = 0;

    await addCloudNetcdfLayer(app, {
      url: "local:air-temperature.nc",
      refs: {},
      variable: "air",
      selector: { time: 0 },
    });

    assert.deepEqual(addCalls.at(-1)?.options?.selector, { time: 0 });
  });
});

describe("addZarrRasterLayer without a selector", () => {
  it("sends an empty selector to the control", async () => {
    installStubModule();
    addCalls.length = 0;

    await addZarrRasterLayer(app, { url: "https://example.org/store.zarr", variable: "sst" });

    assert.deepEqual(addCalls.at(-1)?.options?.selector, {});
  });
});

// A saved Zarr layer reopens as an inert store record: the Zarr control draws it,
// not layer sync, so without a restore it sits in the Layers panel and paints
// nothing on MapLibre.
describe("restoreZarrLayers", () => {
  const SST_URL = "https://data.source.coop/opengeos/data/zarr/noaa-oisst-v2-monthly.zarr";

  function savedZarrLayer(id: string, name: string, url = SST_URL) {
    return {
      id,
      name,
      type: "zarr" as const,
      source: {
        clim: [-2, 32] as [number, number],
        colormap: ["#30123b", "#7a0403"],
        sourceId: id,
        type: "raster",
        url,
        variable: "sst",
      },
      visible: true,
      opacity: 0.85,
      style: { fillOpacity: 1 } as never,
      metadata: {
        externalNativeLayer: true,
        nativeLayerIds: [id],
        paintMode: "plugin",
        sourceKind: "zarr-url",
        description: "kept",
      },
      sourcePath: url,
    };
  }

  function otherLayer(id: string) {
    return {
      id,
      name: id,
      type: "geojson" as const,
      source: {},
      visible: true,
      opacity: 1,
      style: {} as never,
      metadata: {},
    };
  }

  it("re-adds a reopened project's Zarr layer with its saved settings", async () => {
    installStubModule();
    // Round-trip the record through the real project file, so this also pins
    // that saving writes everything a restore needs.
    const id = await addZarrRasterLayer(app, {
      url: SST_URL,
      variable: "sst",
      name: "Sea surface temperature",
      clim: [-2, 32],
      colormap: ["#30123b", "#7a0403"],
      opacity: 0.85,
    });
    useAppStore.getState().setLayerVisibility(id, false);
    const project = parseProject(serializeProject(projectFromStore(useAppStore.getState())));
    // Opening a project drops the session's layers, and the control's with them.
    useAppStore.setState({ layers: [] });
    useAppStore.setState({ layers: [otherLayer("below"), ...project.layers, otherLayer("above")] });
    addCalls.length = 0;
    visibilityCalls.length = 0;

    await restoreZarrLayers(app);

    assert.equal(addCalls.length, 1);
    const call = addCalls[0];
    assert.equal(call.url, SST_URL);
    assert.equal(call.variable, "sst");
    assert.deepEqual(call.options?.clim, [-2, 32]);
    assert.deepEqual(call.options?.colormap, ["#30123b", "#7a0403"]);
    assert.deepEqual(call.options?.selector, {});
    assert.equal(call.options?.opacity, 0.85);

    const layers = useAppStore.getState().layers;
    assert.deepEqual(
      layers.map((layer) => layer.type),
      ["geojson", "zarr", "geojson"],
      "the live layer takes the saved record's place, not a second entry",
    );
    const restored = layers[1];
    assert.equal(restored.name, "Sea surface temperature");
    assert.equal(restored.visible, false);
    assert.ok(
      visibilityCalls.some((c) => c.layerId === restored.id && c.visible === false),
      "a layer saved hidden stays hidden",
    );
    assert.ok(getExternalNativePaintBridge(restored.id), "panels reach the restored layer");
  });

  it("keeps saved metadata and moves aside a record whose id the control reuses", async () => {
    installStubModule();
    // Learn the control's next id, then save two records that collide with the
    // ids it will hand out: the first restore is given the second record's id.
    const probe = await addZarrRasterLayer(app, {
      url: "https://example.org/a.zarr",
      variable: "x",
    });
    const next = Number(probe.split("-").at(-1)) + 1;
    useAppStore.setState({
      layers: [
        savedZarrLayer(`zarr-layer-${next + 1}`, "First"),
        savedZarrLayer(`zarr-layer-${next}`, "Second"),
      ],
    });
    addCalls.length = 0;

    await restoreZarrLayers(app);

    assert.equal(addCalls.length, 2);
    const layers = useAppStore.getState().layers;
    assert.deepEqual(
      layers.map((layer) => [layer.id, layer.name]),
      [
        [`zarr-layer-${next}`, "First"],
        [`zarr-layer-${next + 1}`, "Second"],
      ],
    );
    assert.equal(layers[0].metadata.description, "kept");
    assert.deepEqual(layers[0].metadata.nativeLayerIds, [`zarr-layer-${next}`]);
  });

  it("moves aside a skipped local record that holds the id the control hands out", async () => {
    installStubModule();
    const probe = await addZarrRasterLayer(app, {
      url: "https://example.org/b.zarr",
      variable: "x",
    });
    const next = Number(probe.split("-").at(-1)) + 1;
    useAppStore.setState({
      layers: [
        savedZarrLayer(`zarr-layer-${next}`, "Folder", "local-zarr:cube?1"),
        savedZarrLayer(`zarr-layer-${next + 5}`, "SST"),
      ],
    });

    await restoreZarrLayers(app);

    const layers = useAppStore.getState().layers;
    assert.equal(new Set(layers.map((layer) => layer.id)).size, 2, "ids stay unique");
    assert.deepEqual(
      layers.map((layer) => layer.name),
      ["Folder", "SST"],
    );
    assert.equal(layers[1].id, `zarr-layer-${next}`);
  });

  it("drops the live layer when its record is removed while the store loads", async () => {
    installStubModule();
    // A probe add first, so the control exists and its live count is known.
    await addZarrRasterLayer(app, { url: "https://example.org/c.zarr", variable: "x" });
    useAppStore.setState({ layers: [savedZarrLayer("gone", "Gone")] });
    addCalls.length = 0;
    const liveBefore = stubControl()?.getLayersMap().size;
    beforeNextAdd = () => useAppStore.setState({ layers: [] });

    await restoreZarrLayers(app);

    assert.equal(addCalls.length, 1, "the restore reached the control");
    assert.deepEqual(useAppStore.getState().layers, []);
    assert.equal(stubControl()?.getLayersMap().size, liveBefore, "the live layer is dropped");
  });

  it("leaves another project's record alone when it opens mid-restore", async () => {
    installStubModule();
    await addZarrRasterLayer(app, { url: "https://example.org/d.zarr", variable: "x" });
    useAppStore.setState({ layers: [savedZarrLayer("zarr-layer-1", "Project A")] });
    const liveBefore = stubControl()?.getLayersMap().size;
    // Project B opens while A's store loads, with its own layer under the same id.
    const projectB = savedZarrLayer("zarr-layer-1", "Project B", "https://example.org/b.zarr");
    beforeNextAdd = () => useAppStore.setState({ layers: [projectB] });

    await restoreZarrLayers(app);

    const layers = useAppStore.getState().layers;
    assert.equal(layers.length, 1);
    assert.equal(layers[0].name, "Project B");
    assert.equal(layers[0].source.url, "https://example.org/b.zarr");
    assert.equal(stubControl()?.getLayersMap().size, liveBefore, "A's live layer is dropped");
  });

  it("does not send saved headers over plain HTTP", async () => {
    installStubModule();
    const layer = savedZarrLayer("insecure", "Insecure", "http://example.org/private.zarr");
    useAppStore.setState({
      layers: [{ ...layer, source: { ...layer.source, headers: { authorization: TOKEN } } }],
    });
    addCalls.length = 0;
    const warn = console.warn;
    console.warn = () => {};
    try {
      await restoreZarrLayers(app);
    } finally {
      console.warn = warn;
    }
    assert.equal(addCalls.length, 0);
    assert.equal(useAppStore.getState().layers.length, 1);
  });

  it("restores each record once and skips stores the URL alone cannot open", async () => {
    installStubModule();
    useAppStore.setState({
      layers: [
        savedZarrLayer("saved-sst", "SST"),
        savedZarrLayer("local", "Folder", "local-zarr:cube?1"),
      ],
    });
    addCalls.length = 0;

    await Promise.all([restoreZarrLayers(app), restoreZarrLayers(app)]);
    await restoreZarrLayers(app);

    assert.deepEqual(
      addCalls.map((call) => call.url),
      [SST_URL],
    );
    assert.equal(useAppStore.getState().layers.length, 2);
  });

  it("reopens a saved Icechunk branch once with its reader and saved settings", async () => {
    installStubModule();
    __resetIcechunkRepositoriesForTests();
    const url = "https://example.org/repo#icechunk=release%2F2026%20%231%2Btest";
    const reader: ZarrKeyReader = { get: async () => undefined };
    await shareRepositoryOpen(
      repositoryKey("https://example.org/repo", "release/2026 #1+test"),
      async () => reader,
    );
    const initial = savedZarrLayer("saved-ice", "Saved repository", url);
    const saved = {
      ...initial,
      visible: false,
      source: { ...initial.source, selector: { time: 2 } },
    };
    useAppStore.setState({ layers: [saved] });
    addCalls.length = 0;
    await Promise.all([restoreZarrLayers(app), restoreZarrLayers(app)]);
    await restoreZarrLayers(app);
    assert.equal(addCalls.length, 1);
    assert.equal(addCalls[0].url, url);
    assert.equal(addCalls[0].options?.store, reader);
    assert.deepEqual(addCalls[0].options?.selector, { time: 2 });
    assert.deepEqual(addCalls[0].options?.clim, [-2, 32]);
    const restored = useAppStore.getState().layers[0];
    assert.equal(restored.source.url, url);
    assert.equal(restored.name, saved.name);
    assert.equal(restored.visible, false);
    assert.equal(restored.opacity, saved.opacity);
    __resetIcechunkRepositoriesForTests();
  });

  it("does not publish an Icechunk restore into a replacement project with the same source", async () => {
    installStubModule();
    __resetIcechunkRepositoriesForTests();
    let finish!: (reader: ZarrKeyReader) => void;
    const opening = shareRepositoryOpen(
      repositoryKey("https://example.org/replaced", "main"),
      () =>
        new Promise<ZarrKeyReader>((resolve) => {
          finish = resolve;
        }),
    );
    const url = "https://example.org/replaced#icechunk=main";
    const layer = savedZarrLayer("same-id", "Old project", url);
    useAppStore.setState({ layers: [layer] });
    addCalls.length = 0;
    const pending = restoreZarrLayers(app);
    await new Promise<void>((resolve) => setImmediate(resolve));
    useAppStore.getState().newProject({ layers: [{ ...layer, name: "Replacement project" }] });
    const replacement = restoreZarrLayers(app);
    finish({ get: async () => undefined });
    await opening;
    await pending;
    await replacement;
    assert.equal(addCalls.length, 1);
    assert.equal(useAppStore.getState().layers[0].name, "Replacement project");
    __resetIcechunkRepositoriesForTests();
  });

  it("preserves a failed Icechunk placeholder and permits a later retry", async () => {
    installStubModule();
    __resetIcechunkRepositoriesForTests();
    let fail!: (error: Error) => void;
    const key = repositoryKey("https://example.org/retry", "main");
    const opening = shareRepositoryOpen(
      key,
      () =>
        new Promise<ZarrKeyReader>((_resolve, reject) => {
          fail = reject;
        }),
    );
    void opening.catch(() => {});
    const layer = savedZarrLayer(
      "retry",
      "Keep this layer",
      "https://example.org/retry#icechunk=main",
    );
    useAppStore.setState({ layers: [layer] });
    addCalls.length = 0;
    const warn = console.warn;
    console.warn = () => {};
    try {
      const pending = restoreZarrLayers(app);
      await new Promise<void>((resolve) => setImmediate(resolve));
      fail(new Error("Repository temporarily unavailable"));
      await pending;
      assert.equal(addCalls.length, 0);
      assert.equal(useAppStore.getState().layers[0], layer);
      await shareRepositoryOpen(key, async () => ({ get: async () => undefined }));
      await restoreZarrLayers(app);
      assert.equal(addCalls.length, 1);
      assert.equal(useAppStore.getState().layers[0].name, layer.name);
    } finally {
      console.warn = warn;
      __resetIcechunkRepositoriesForTests();
    }
  });

  it("leaves the record in place when the store fails to load", async () => {
    installStubModule();
    useAppStore.setState({ layers: [savedZarrLayer("broken", "Broken")] });
    failNextAdd = "Failed to load Zarr: 404";
    const warn = console.warn;
    console.warn = () => {};
    try {
      await restoreZarrLayers(app);
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(
      useAppStore.getState().layers.map((layer) => layer.id),
      ["broken"],
    );
  });
});
