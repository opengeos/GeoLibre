import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { useAppStore, type ZarrLayerSelector } from "@geolibre/core";
import {
  __setComponentsModuleLoaderForTests,
  addCloudNetcdfLayer,
  addZarrRasterLayer,
  queryZarrLayer,
  setZarrLayerSelector,
  type ComponentsModules,
} from "../packages/plugins/src/plugins/maplibre-components.ts";
import {
  __resetTemporalLayersForTests,
  getTemporalLayerAdapter,
} from "../packages/plugins/src/plugins/temporal-layers.ts";
import { __resetZarrTimeAttributeCacheForTests } from "../packages/plugins/src/plugins/zarr-time-axis.ts";
import { restoreArcgisZarrLayers } from "../packages/plugins/src/plugins/components/zarr";
import { geojsonLayer } from "./helpers/layer-fixtures";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";
import {
  getZarrStore,
  resolveZarrStore,
  shareRepositoryOpen,
  repositoryKey,
  __resetIcechunkRepositoriesForTests,
} from "../packages/map/src/zarr-source";

/** Small CF grid whose time axis is read through the real Zarrita path. */
function nativeTimeReader(timeAttributes: Record<string, string> = {}) {
  const bytes = new Map<string, Uint8Array>();
  for (const [name, shape, dimensions] of [
    ["air", [2, 2, 2], ["time", "lat", "lon"]],
    ["time", [2], ["time"]],
  ] as const) {
    bytes.set(
      `/${name}/.zarray`,
      new TextEncoder().encode(
        JSON.stringify({
          zarr_format: 2,
          shape,
          chunks: shape,
          dtype: "<f8",
          fill_value: null,
          order: "C",
          filters: null,
          compressor: null,
        }),
      ),
    );
    bytes.set(
      `/${name}/.zattrs`,
      new TextEncoder().encode(
        JSON.stringify({
          _ARRAY_DIMENSIONS: dimensions,
          ...(name === "time" ? timeAttributes : {}),
        }),
      ),
    );
  }
  bytes.set("/time/0", new Uint8Array(new Float64Array([0, 1]).buffer));
  return { get: async (key: string) => bytes.get(key) };
}

// A Zarr cube's time is an internal dimension, so `addZarrLayer` registers a
// temporal adapter that the Time Slider drives through `setSelector`
// (opengeos/GeoLibre#1448). This drives the real registration path with a
// stand-in for maplibre-gl-components' ZarrLayerControl.

const STORE_URL = "https://example.org/era5.zarr";
// A daily axis stored the CF way: raw offsets plus a `units` attribute. Only the
// store metadata can say these are days-since-2020, not calendar years.
const RAW_TIME_VALUES = [0, 1, 2, 3, 4];
const selectorCalls: {
  layerId: string;
  selector: ZarrLayerSelector;
}[] = [];
const queryCalls: {
  layerId: string;
  selector: unknown;
}[] = [];
let setSelectorHook:
  | ((layerId: string, selector: ZarrLayerSelector) => Promise<void> | void)
  | null = null;
let dimensionValues: Record<string, (number | string)[]> = {};
// How the stub's layer instance keeps its coordinates: on the layer (up to
// zarr-layer 0.12), on a loaded `regionRenderer` whose cache a selector by
// index leaves empty (0.13), or with only a subset of dimensions cached (0.13
// mixed value + index selector).
let instanceShape: "layer" | "layerWithRenderer" | "emptyRegionRenderer" | "partialRegionRenderer" =
  "layer";
// Keys read through the renderer's own store, to tell it apart from the reader
// registered under the layer id.
const rendererStoreReads: string[] = [];

/** Wrap a store so reads through it are recorded. */
function spyStore(store: unknown) {
  const inner = store as { get: (key: string) => Promise<Uint8Array | undefined> };
  return {
    get: (key: string) => {
      rendererStoreReads.push(key);
      return inner.get(key);
    },
  };
}
// The live stub, so a test can drive the control's own `layerremove` path.
let controlInstance: ZarrLayerControlStub | null = null;
// Adds inside `addLayer` right now, and the high-water mark across a test. The
// control's `layeradd` carries no correlation id, so two adds in flight at once
// is precisely the condition under which each latches onto the other's layer.
let addsInFlight = 0;
let maxAddsInFlight = 0;

class ZarrLayerControlStub {
  private handlers = new Map<string, Set<(event: unknown) => void>>();
  private layers: {
    id: string;
    url: string;
    variable: string;
    colormap: string[];
    clim: [number, number];
    opacity: number;
    selector?: ZarrLayerSelector;
  }[] = [];
  private instances = new Map<string, unknown>();
  private counter = 0;
  // The panel state the plugin writes its selector error into.
  _state: { error: string | null; status: string | null } = { error: null, status: null };
  _render() {}

  constructor() {
    controlInstance = this;
  }

  on(event: string, handler: (event: unknown) => void) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
  }

  off(event: string, handler: (event: unknown) => void) {
    this.handlers.get(event)?.delete(handler);
  }

  hide() {}

  /** Ids by variable, so a test can tell two overlapping adds apart. */
  idForVariable(variable: string): string | undefined {
    return this.layers.find((layer) => layer.variable === variable)?.id;
  }

  async addLayer(
    url?: string,
    variable?: string,
    options?: { selector?: ZarrLayerSelector; store?: unknown },
  ) {
    // Real asynchrony wide enough that two adds fired together are both parked
    // here at once if the plugin does not serialize them -- which is when their
    // `layeradd` events cross and each add latches onto the other's layer.
    addsInFlight += 1;
    maxAddsInFlight = Math.max(maxAddsInFlight, addsInFlight);
    // Real asynchrony wide enough that two adds fired together are both parked
    // here at once unless the plugin serializes them.
    await new Promise((resolve) => setTimeout(resolve, 25));
    addsInFlight -= 1;
    const id = `zarr-layer-${this.counter++}`;
    this.layers.push({
      id,
      url: url ?? "",
      variable: variable ?? "",
      colormap: ["#000000"],
      clim: [0, 1],
      opacity: 1,
      // Reported back on the event, as the real control does.
      ...(options?.selector ? { selector: options.selector } : {}),
    });
    // Mirrors the renderer: the loaded coordinates hang off the layer instance,
    // and the raw (undecoded) values are what the adapter has to work from.
    this.instances.set(id, {
      // 0.12.1 keeps a filled cache on the layer and may have a renderer
      // with an empty one; 0.13 caches nothing on the layer. The renderer
      // opened the store it was handed.
      ...(instanceShape === "layer"
        ? { dimensionValues }
        : instanceShape === "layerWithRenderer"
          ? {
              dimensionValues,
              regionRenderer: { dimensionValues: {} },
              zarrStore: { store: spyStore(options?.store) },
            }
          : instanceShape === "partialRegionRenderer"
            ? {
                regionRenderer: {
                  dimensionValues: { band: ["prec", "tavg"] },
                  dimIndices: {
                    band: { index: 0 },
                    time: { index: 1 },
                    lat: { index: 2 },
                    lon: { index: 3 },
                  },
                },
                zarrStore: { store: spyStore(options?.store) },
              }
            : {
                regionRenderer: { dimensionValues: {} },
                zarrStore: { store: spyStore(options?.store) },
              }),
      setSelector: async (selector: ZarrLayerSelector) => {
        selectorCalls.push({ layerId: id, selector });
        await setSelectorHook?.(id, selector);
      },
      queryData: async (_geometry: unknown, selector?: unknown) => {
        queryCalls.push({ layerId: id, selector });
        return { dimensions: [], coordinates: {} };
      },
    });
    this.emit("layeradd", { url, layerId: id, state: { layers: this.layers } });
  }

  getLayersMap() {
    return this.instances;
  }

  setLayerOpacity() {}
  setLayerVisibility() {}

  // The real control drops the layer and announces it with the surviving state,
  // which is how the plugin learns to prune its store layer and its adapter.
  removeLayer(id?: string) {
    if (!id) return;
    this.layers = this.layers.filter((layer) => layer.id !== id);
    this.instances.delete(id);
    // The real panel re-renders on removal and clears its message.
    this._state = { error: null, status: null };
    this.emit("layerremove", { layerId: id, state: { layers: this.layers } });
  }

  private emit(event: string, payload: unknown) {
    for (const handler of this.handlers.get(event) ?? []) handler(payload);
  }
}

const app = {
  addMapControl: () => true,
  removeMapControl: () => {},
  getMap: () => null,
} as unknown as GeoLibreAppAPI;

function installStubModule(): void {
  __setComponentsModuleLoaderForTests(
    (): Promise<ComponentsModules> =>
      Promise.resolve([
        { ZarrLayerControl: ZarrLayerControlStub } as unknown as NonNullable<ComponentsModules[0]>,
        null,
      ]),
  );
}

/** Serve the store's consolidated metadata so the CF units can be read. */
function installFetchStub(attributes: Record<string, unknown> | null): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (attributes && url === `${STORE_URL}/.zmetadata`) {
      return {
        ok: true,
        json: async () => ({ metadata: { "time/.zattrs": attributes } }),
      };
    }
    return { ok: false, json: async () => ({}) };
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** Wait for the adapter the add path registers asynchronously. */
async function waitForAdapter(layerId: string, attempts = 40) {
  for (let i = 0; i < attempts; i += 1) {
    const adapter = getTemporalLayerAdapter(layerId);
    if (adapter) return adapter;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return undefined;
}

beforeEach(() => {
  dimensionValues = { time: [...RAW_TIME_VALUES], lat: [0, 1], lon: [0, 1] };
  instanceShape = "layer";
  rendererStoreReads.length = 0;
  selectorCalls.length = 0;
  queryCalls.length = 0;
  setSelectorHook = null;
  addsInFlight = 0;
  maxAddsInFlight = 0;
  installStubModule();
});

afterEach(() => {
  useAppStore.setState({ layers: [] });
  __resetTemporalLayersForTests();
  __resetZarrTimeAttributeCacheForTests();
  __resetIcechunkRepositoriesForTests();
});

it("does not apply an old time axis to a replacement project reusing its layer id", async () => {
  const previousRenderer = useAppStore.getState().primaryRenderer;
  useAppStore.setState({ primaryRenderer: "arcgis" });
  let reportRequested!: () => void;
  const requested = new Promise<void>((resolve) => {
    reportRequested = resolve;
  });
  let finish!: (attributes: { units: string }) => void;
  const attributes = new Promise<{ units: string }>((resolve) => {
    finish = resolve;
  });
  try {
    const id = await addZarrRasterLayer(
      { ...app, getMapRenderer: () => "arcgis" },
      {
        url: "https://example.org/native-a#icechunk=main",
        variable: "air",
        store: nativeTimeReader(),
        readTimeAttributes: () => {
          reportRequested();
          return attributes;
        },
      },
    );
    await requested;
    const layer = useAppStore.getState().layers.find((item) => item.id === id)!;
    useAppStore.getState().newProject({
      layers: [
        {
          ...layer,
          source: {
            ...layer.source,
            url: "https://example.org/native-b#icechunk=main",
            selector: { time: "2020-01-02" },
          },
        },
      ],
    });
    useAppStore.setState({ primaryRenderer: "arcgis" });
    finish({ units: "days since 2020-01-01" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(useAppStore.getState().layers[0].source.selector, { time: "2020-01-02" });
    assert.equal(getTemporalLayerAdapter(id), undefined);
  } finally {
    useAppStore.setState({ primaryRenderer: previousRenderer });
  }
});

for (const variable of ["air", "non_temporal"]) {
  it(`removes a completed native time adapter on same-ID project replacement (${variable})`, async () => {
    const previousRenderer = useAppStore.getState().primaryRenderer;
    useAppStore.setState({ primaryRenderer: "arcgis" });
    try {
      const id = await addZarrRasterLayer(
        { ...app, getMapRenderer: () => "arcgis" },
        {
          url: "https://example.org/completed#icechunk=main",
          variable: "air",
          store: nativeTimeReader(),
          readTimeAttributes: async () => ({ units: "days since 2020-01-01" }),
        },
      );
      const adapter = await waitForAdapter(id);
      assert.ok(adapter);
      useAppStore.getState().updateLayer(id, { name: "Renamed cube" });
      assert.equal(getTemporalLayerAdapter(id), adapter, "renaming preserves the current adapter");
      const layer = useAppStore.getState().layers.find((item) => item.id === id)!;
      useAppStore.getState().newProject({
        layers: [{ ...layer, source: { ...layer.source, variable } }],
      });
      assert.equal(
        getTemporalLayerAdapter(id),
        undefined,
        "the old time axis cannot bind to the replacement",
      );
    } finally {
      useAppStore.setState({ primaryRenderer: previousRenderer });
    }
  });
}

it("drops a session reader before reopening a different source with the same layer id", async () => {
  const previousRenderer = useAppStore.getState().primaryRenderer;
  useAppStore.setState({ primaryRenderer: "arcgis" });
  const originalReader = nativeTimeReader();
  const replacementReader = nativeTimeReader();
  try {
    const id = await addZarrRasterLayer(
      { ...app, getMapRenderer: () => "arcgis" },
      {
        url: "https://example.org/native-a#icechunk=main",
        variable: "air",
        store: originalReader,
        readTimeAttributes: async () => ({ units: "days since 2020-01-01" }),
      },
    );
    assert.equal(getZarrStore(id), originalReader);
    const layer = useAppStore.getState().layers.find((item) => item.id === id)!;
    const replacement = {
      ...layer,
      source: { ...layer.source, url: "https://example.org/native-b#icechunk=main" },
    };
    await shareRepositoryOpen(
      repositoryKey("https://example.org/native-b", "main"),
      async () => replacementReader,
    );
    useAppStore.getState().newProject({ layers: [replacement] });
    assert.equal(getZarrStore(id), undefined);
    assert.equal(await resolveZarrStore(replacement), replacementReader);
  } finally {
    useAppStore.setState({ primaryRenderer: previousRenderer });
  }
});

it("restores a native time axis from a saved repository URL with surrounding whitespace", async () => {
  const previousRenderer = useAppStore.getState().primaryRenderer;
  const url = "https://example.org/whitespace";
  const backing = nativeTimeReader();
  const reader = {
    get: async (key: string) =>
      key === "/time/.zattrs"
        ? new TextEncoder().encode(
            JSON.stringify({ _ARRAY_DIMENSIONS: ["time"], units: "days since 2020-01-01" }),
          )
        : backing.get(key),
  };
  await shareRepositoryOpen(repositoryKey(url, "main"), async () => reader);
  const layer = geojsonLayer({
    id: "whitespace-time",
    type: "zarr",
    source: { url: " https://example.org/whitespace#icechunk=main ", variable: "air" },
  });
  useAppStore.setState({ primaryRenderer: "arcgis", layers: [layer] });
  try {
    restoreArcgisZarrLayers();
    const adapter = await waitForAdapter(layer.id);
    assert.ok(adapter, "native rendering and temporal metadata use the same normalized repository");
    assert.deepEqual(adapter.getTimeValues(), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2)]);
  } finally {
    useAppStore.setState({ primaryRenderer: previousRenderer });
  }
});

// Run before a MapLibre control can install its own removal subscription.
it("registers ArcGIS kerchunk time units once without an attribute-less HTTP fallback", async () => {
  const refs: Record<string, string> = {};
  for (const [name, shape, dimensions] of [
    ["air", [2, 2, 2], ["time", "lat", "lon"]],
    ["time", [2], ["time"]],
  ] as const) {
    refs[`${name}/.zarray`] = JSON.stringify({
      zarr_format: 2,
      shape,
      chunks: shape,
      dtype: "<f8",
      fill_value: null,
      order: "C",
      filters: null,
      compressor: null,
    });
    refs[`${name}/.zattrs`] = JSON.stringify({
      _ARRAY_DIMENSIONS: dimensions,
      ...(name === "time" ? { units: "days since 2020-01-01" } : {}),
    });
  }
  refs["time/0"] = `base64:${Buffer.from(new Float64Array([0, 1]).buffer).toString("base64")}`;
  const previousRenderer = useAppStore.getState().primaryRenderer;
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;
  useAppStore.setState({ primaryRenderer: "arcgis" });
  try {
    await addCloudNetcdfLayer(
      { ...app, getMapRenderer: () => "arcgis" },
      {
        url: "https://example.org/cube.json",
        variable: "air",
        refs,
      },
    );
    const layer = useAppStore.getState().layers.at(-1)!;
    const adapter = await waitForAdapter(layer.id);
    assert.ok(adapter);
    assert.deepEqual(adapter.getTimeValues(), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2)]);
    assert.equal(requests, 0, "the manifest supplies all metadata, including CF units");
    assert.ok(layer.source.kerchunkRefs);
    assert.equal(controlInstance, null, "ArcGIS must not initialize the MapLibre control");
    useAppStore.getState().removeLayer(layer.id);
    assert.equal(getTemporalLayerAdapter(layer.id), undefined);

    await addCloudNetcdfLayer(
      { ...app, getMapRenderer: () => "arcgis" },
      { url: "local:decoded.nc", variable: "air", refs },
    );
    const localLayer = useAppStore.getState().layers.at(-1)!;
    assert.equal(
      "kerchunkRefs" in localLayer.source,
      false,
      "inline local raster bytes must stay out of persisted project JSON",
    );
    const localAdapter = await waitForAdapter(localLayer.id);
    assert.deepEqual(localAdapter?.getTimeValues(), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2)]);
    useAppStore.getState().removeLayer(localLayer.id);
  } finally {
    globalThis.fetch = previousFetch;
    useAppStore.setState({ primaryRenderer: previousRenderer });
  }
});

it("decodes a pyramid's time axis with the units of the level it was read from (#4136)", async () => {
  const array = (shape: number[]) =>
    JSON.stringify({
      zarr_format: 2,
      shape,
      chunks: shape,
      dtype: "<f8",
      fill_value: null,
      order: "C",
      filters: null,
      compressor: null,
    });
  const refs: Record<string, string> = {
    ".zgroup": JSON.stringify({ zarr_format: 2 }),
    ".zattrs": JSON.stringify({ multiscales: [{ datasets: [{ path: "2" }] }] }),
    "2/air/.zarray": array([2, 2, 2]),
    "2/air/.zattrs": JSON.stringify({ _ARRAY_DIMENSIONS: ["time", "lat", "lon"] }),
    "2/time/.zarray": array([2]),
    "2/time/.zattrs": JSON.stringify({
      _ARRAY_DIMENSIONS: ["time"],
      units: "days since 2020-01-01",
    }),
    "2/time/0": `base64:${Buffer.from(new Float64Array([0, 1]).buffer).toString("base64")}`,
  };
  const previousRenderer = useAppStore.getState().primaryRenderer;
  useAppStore.setState({ primaryRenderer: "arcgis" });
  try {
    await addCloudNetcdfLayer(
      { ...app, getMapRenderer: () => "arcgis" },
      { url: "https://example.org/pyramid.json", variable: "air", refs },
    );
    const layer = useAppStore.getState().layers.at(-1)!;
    const adapter = await waitForAdapter(layer.id);
    assert.deepEqual(adapter?.getTimeValues(), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2)]);
    useAppStore.getState().removeLayer(layer.id);
  } finally {
    useAppStore.setState({ primaryRenderer: previousRenderer });
  }
});

describe("a Zarr layer's temporal adapter", () => {
  it("keeps a caller's later edits out of the layer's selector (#4136)", async () => {
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    try {
      const initial = { selected: 0, type: "index" as const };
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "t2m",
        selector: { time: initial },
      });
      const saved = () =>
        useAppStore.getState().layers.find((layer) => layer.id === id)?.source.selector;
      await waitForAdapter(id);
      initial.selected = 4;
      assert.deepEqual(saved(), { time: { selected: 0, type: "index" } });
      const next = { selected: 1, type: "index" as const };
      assert.equal(await setZarrLayerSelector(id, { time: next }), true);
      next.selected = 3;
      assert.deepEqual(saved(), { time: { selected: 1, type: "index" } });
    } finally {
      restoreFetch();
    }
  });

  it("registers an adapter whose axis is decoded with the store's CF units", async () => {
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "t2m",
      });
      const adapter = await waitForAdapter(id);
      assert.ok(adapter, "expected addZarrLayer to register a temporal adapter");
      assert.equal(adapter.dimension, "time");
      assert.deepEqual(adapter.getTimeValues(), [
        Date.UTC(2020, 0, 1),
        Date.UTC(2020, 0, 2),
        Date.UTC(2020, 0, 3),
        Date.UTC(2020, 0, 4),
        Date.UTC(2020, 0, 5),
      ]);
    } finally {
      restoreFetch();
    }
  });

  it("reads the time axis from the store when zarr-layer 0.13 cached none (#4100)", async () => {
    instanceShape = "emptyRegionRenderer";
    const id = await addZarrRasterLayer(app, {
      url: STORE_URL,
      variable: "air",
      store: nativeTimeReader(),
      readTimeAttributes: async () => ({ units: "days since 2020-01-01" }),
    });
    const adapter = await waitForAdapter(id);
    assert.ok(adapter, "expected the store's time coordinate to register an adapter");
    assert.equal(adapter.dimension, "time");
    assert.deepEqual(adapter.getTimeValues(), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2)]);
    assert.ok(
      rendererStoreReads.some((key) => key.startsWith("/time/")),
      "expected the coordinates to be read through the renderer's own store",
    );
  });

  for (const [name, node, expected] of [
    ["uses a plugin's units when the store's cannot be decoded", { units: "steps" }, true],
    ["keeps the store's unsupported calendar over a plugin's", { calendar: "360_day" }, false],
  ] as const) {
    it(`${name} (#4136)`, async () => {
      instanceShape = "emptyRegionRenderer";
      let asked = 0;
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "air",
        store: nativeTimeReader(node),
        readTimeAttributes: async () => {
          asked += 1;
          return { units: "days since 2020-01-01", calendar: "standard" };
        },
      });
      const adapter = await waitForAdapter(id);
      assert.equal(asked, 1);
      assert.equal(Boolean(adapter), expected);
    });
  }

  it("uses zarr-layer 0.12's own cache when its renderer's is empty, without reading the store", async () => {
    instanceShape = "layerWithRenderer";
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "air",
        store: nativeTimeReader(),
        readTimeAttributes: async () => ({ units: "days since 2020-01-01" }),
      });
      const adapter = await waitForAdapter(id);
      assert.ok(adapter);
      // RAW_TIME_VALUES from the layer's cache, not the store's two steps.
      assert.equal(adapter.getTimeValues().length, RAW_TIME_VALUES.length);
      assert.deepEqual(rendererStoreReads, []);
    } finally {
      restoreFetch();
    }
  });

  it("steps the renderer to the slice nearest the date it is given", async () => {
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "t2m",
      });
      const adapter = await waitForAdapter(id);
      assert.ok(adapter);

      // A date between two slices snaps to the closer one, so a month-stepping
      // timeline over a daily cube still lands on a real time value.
      await adapter.setTime(new Date(Date.UTC(2020, 0, 3, 20)));
      assert.deepEqual(selectorCalls.at(-1), {
        layerId: id,
        selector: { time: { selected: 3, type: "index" } },
      });

      // A date past the end of the axis clamps rather than failing.
      await adapter.setTime(new Date(Date.UTC(2030, 0, 1)));
      assert.deepEqual(selectorCalls.at(-1), {
        layerId: id,
        selector: { time: { selected: 4, type: "index" } },
      });

      // The selector is written back to the store, so the Metadata panel and the
      // project file show the slice on screen.
      const layer = useAppStore.getState().layers.find((item) => item.id === id);
      assert.deepEqual(layer?.metadata.selector, { time: { selected: 4, type: "index" } });
    } finally {
      restoreFetch();
    }
  });

  it("registers no adapter for a cube with no time dimension", async () => {
    dimensionValues = { month: [1, 2, 3], band: [0, 1] };
    const restoreFetch = installFetchStub(null);
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "climate",
      });
      assert.equal(await waitForAdapter(id, 6), undefined);
    } finally {
      restoreFetch();
    }
  });

  it("gives each add its own context when two adds of one store are fired together", async () => {
    // The `layeradd` event carries no correlation id, so overlapping adds would
    // each latch onto the other's event and resolve the wrong layer's time axis.
    // Both programmatic entry points share one queue for exactly this reason, so
    // a NetCDF add's inline kerchunk attributes and a Zarr add's store metadata
    // cannot be swapped even when both target the same store.
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    try {
      const netcdf = addCloudNetcdfLayer(app, {
        url: STORE_URL,
        variable: "nc",
        refs: { "time/.zattrs": JSON.stringify({ units: "days since 2000-01-01" }) },
      });
      const zarr = addZarrRasterLayer(app, { url: STORE_URL, variable: "zarr" });
      await Promise.all([netcdf, zarr]);

      assert.equal(
        maxAddsInFlight,
        1,
        "expected the plugin to serialize programmatic adds; overlapping adds cross their `layeradd` events",
      );

      const netcdfId = controlInstance?.idForVariable("nc");
      const zarrId = controlInstance?.idForVariable("zarr");
      assert.ok(netcdfId && zarrId, "expected both adds to create a layer");
      const netcdfAdapter = await waitForAdapter(netcdfId);
      const zarrAdapter = await waitForAdapter(zarrId);
      assert.ok(netcdfAdapter, "expected the NetCDF cube to register an adapter");
      assert.ok(zarrAdapter, "expected the Zarr cube to register an adapter");

      // Each axis is decoded from its own source: the references say 2000, the
      // store's own metadata says 2020.
      assert.equal(netcdfAdapter.getTimeValues()[0], Date.UTC(2000, 0, 1));
      assert.equal(zarrAdapter.getTimeValues()[0], Date.UTC(2020, 0, 1));
    } finally {
      restoreFetch();
    }
  });

  it("drops only the removed cube's adapter when the control announces a removal", async () => {
    // Removal is unregistered in two places: the store subscription (covered
    // below) and the control's own `layerremove`. This drives the latter, and
    // asserts a second cube keeps tracking the timeline.
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    try {
      const first = await addZarrRasterLayer(app, { url: STORE_URL, variable: "t2m" });
      const second = await addZarrRasterLayer(app, { url: STORE_URL, variable: "tp" });
      assert.ok(await waitForAdapter(first));
      assert.ok(await waitForAdapter(second));

      controlInstance?.removeLayer(first);

      assert.equal(getTemporalLayerAdapter(first), undefined);
      assert.ok(getTemporalLayerAdapter(second), "expected the surviving cube to keep its adapter");
      assert.equal(
        useAppStore.getState().layers.some((layer) => layer.id === first),
        false,
      );
    } finally {
      restoreFetch();
    }
  });

  it("drops a Zarr panel add whose selector value matches nothing (#3492)", async () => {
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      // The first add creates the control; the second goes through the
      // control's own `layeradd`, the path the Zarr panel's Add Layer takes.
      await addZarrRasterLayer(app, { url: STORE_URL, variable: "t2m" });
      await controlInstance!.addLayer(STORE_URL, "sst", { selector: { time: "1900-01-01" } });
      const id = controlInstance!.idForVariable("sst");
      assert.ok(id);
      for (let i = 0; i < 40 && controlInstance!.getLayersMap().has(id); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(
        useAppStore.getState().layers.some((layer) => layer.id === id),
        false,
        "an unmatched selector must not leave an empty layer row",
      );
      assert.equal(controlInstance!.getLayersMap().has(id), false);
      assert.equal(getTemporalLayerAdapter(id), undefined);
      // The error is written after the removal, so the panel still shows it.
      assert.match(controlInstance!._state.error ?? "", /1900-01-01/);
    } finally {
      console.warn = originalWarn;
      restoreFetch();
    }
  });

  it("keeps a programmatic add whose selector value matches nothing", async () => {
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      // STAC and dynamical keep using the id they are given, so the layer stays.
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "t2m",
        selector: { time: "1900-01-01" },
      });
      assert.ok(await waitForAdapter(id));
      assert.ok(useAppStore.getState().layers.some((layer) => layer.id === id));
    } finally {
      console.warn = originalWarn;
      restoreFetch();
    }
  });

  it("keeps a just-added layer whose selector date is on the axis", async () => {
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "t2m",
        selector: { time: "2020-01-03" },
      });
      assert.ok(await waitForAdapter(id));
      assert.ok(useAppStore.getState().layers.some((layer) => layer.id === id));
      assert.deepEqual(selectorCalls.at(-1)?.selector, { time: { selected: 2, type: "index" } });
    } finally {
      restoreFetch();
    }
  });

  it("reads missing axes from the store when zarr-layer 0.13 cached only another dimension (#4108)", async () => {
    instanceShape = "partialRegionRenderer";
    const id = await addZarrRasterLayer(app, {
      url: STORE_URL,
      variable: "air",
      store: nativeTimeReader({ units: "days since 2020-01-01" }),
    });
    const adapter = await waitForAdapter(id);
    assert.ok(adapter, "expected Time Slider binding even when regionRenderer only cached band");
    assert.deepEqual(adapter.getTimeValues(), [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 2)]);
    assert.ok(rendererStoreReads.length > 0);
  });

  it("resolves bare-number selectors on add and on live panel edits (#4108)", async () => {
    dimensionValues = { time: [29919, 29949, 29979], lat: [0, 1], lon: [0, 1] };
    const restoreFetch = installFetchStub({ units: "days since 1800-01-01" });
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "sst",
        selector: { time: 2 },
      });
      assert.ok(await waitForAdapter(id));
      assert.deepEqual(selectorCalls.at(-1), {
        layerId: id,
        selector: { time: { selected: 2, type: "index" } },
      });
      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        {
          time: { selected: 2, type: "index" },
        },
      );

      // Simulate a live Selector (JSON) box edit from ZarrLayerControl calling
      // instance.setSelector directly with a bare index.
      const instance = controlInstance!.getLayersMap().get(id) as {
        setSelector: (selector: ZarrLayerSelector) => Promise<void>;
      };
      await instance.setSelector({ time: 1 });
      assert.deepEqual(selectorCalls.at(-1), {
        layerId: id,
        selector: { time: { selected: 1, type: "index" } },
      });
      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        {
          time: { selected: 1, type: "index" },
        },
      );

      // An out-of-range bare number in a live panel edit rejects and displays a
      // visible error rather than being silently swallowed.
      await assert.rejects(() => instance.setSelector({ time: 999 }), /Selector value not found/);
      assert.match(controlInstance!._state.error ?? "", /999/);

      // A subsequent valid edit clears the panel error banner.
      await instance.setSelector({ time: 0 });
      assert.equal(controlInstance!._state.error, null);
    } finally {
      console.warn = originalWarn;
      restoreFetch();
    }
  });

  it("drops a Zarr panel add with an out-of-range bare number even without a time axis (#4108)", async () => {
    dimensionValues = { month: [1, 2, 3], band: ["prec", "tavg"] };
    const restoreFetch = installFetchStub(null);
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      await addZarrRasterLayer(app, { url: STORE_URL, variable: "climate" });
      await controlInstance!.addLayer(STORE_URL, "climate2", { selector: { month: 99 } });
      const id = controlInstance!.idForVariable("climate2");
      assert.ok(id);
      for (let i = 0; i < 40 && controlInstance!.getLayersMap().has(id); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(
        useAppStore.getState().layers.some((layer) => layer.id === id),
        false,
      );
      assert.match(controlInstance!._state.error ?? "", /99/);
    } finally {
      console.warn = originalWarn;
      restoreFetch();
    }
  });

  it("waits for dimension context before resolving immediate queries and bare numeric arrays (#4108)", async () => {
    dimensionValues = { time: [29919, 29949, 29979], lat: [0, 1], lon: [0, 1] };
    const restoreFetch = installFetchStub({ units: "days since 1800-01-01" });
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "sst",
      });
      // Immediately query before waitForAdapter(id): must wait for coordinates
      // and resolve both bare scalars and bare numeric arrays to explicit indices.
      await queryZarrLayer(id, { type: "Point", coordinates: [0, 0] }, { time: 2 });
      assert.deepEqual(queryCalls.at(-1), {
        layerId: id,
        selector: { time: { selected: 2, type: "index" } },
      });

      await queryZarrLayer(id, { type: "Point", coordinates: [0, 0] }, { time: [0, 2] });
      assert.deepEqual(queryCalls.at(-1), {
        layerId: id,
        selector: { time: { selected: [0, 2], type: "index" } },
      });

      // Mixed value + index array: for month coordinates [1, 2, 3], 0 falls
      // back to index 0 while 2 matches coordinate value 2 at position 1.
      dimensionValues = { month: [1, 2, 3] };
      const monthId = await addZarrRasterLayer(app, { url: STORE_URL, variable: "month" });
      await queryZarrLayer(monthId, { type: "Point", coordinates: [0, 0] }, { month: [0, 2] });
      assert.deepEqual(queryCalls.at(-1), {
        layerId: monthId,
        selector: { month: { selected: [0, 1], type: "index" } },
      });
    } finally {
      restoreFetch();
    }
  });

  it("orders overlapping internal and live panel selector writes and gates on ownership (#4108)", async () => {
    dimensionValues = { time: [29919, 29949, 29979], lat: [0, 1], lon: [0, 1] };
    const restoreFetch = installFetchStub({ units: "days since 1800-01-01" });
    try {
      const id = await addZarrRasterLayer(app, { url: STORE_URL, variable: "sst" });
      assert.ok(await waitForAdapter(id));
      const instance = controlInstance!.getLayersMap().get(id) as {
        setSelector: (selector: ZarrLayerSelector) => Promise<void>;
      };

      // Pause the first internal update while a newer live panel edit completes.
      let releaseFirst!: () => void;
      const firstPaused = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstCall = true;
      setSelectorHook = async () => {
        if (firstCall) {
          firstCall = false;
          await firstPaused;
        }
      };

      const internalPromise = setZarrLayerSelector(id, { time: { selected: 1, type: "index" } });
      await instance.setSelector({ time: 2 });
      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        { time: { selected: 2, type: "index" } },
      );

      releaseFirst();
      assert.equal(await internalPromise, false);
      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        { time: { selected: 2, type: "index" } },
      );

      // A live panel edit that finishes after a project switch must not write
      // onto a replacement layer reusing the same id.
      let releaseSwitched!: () => void;
      const switchedPaused = new Promise<void>((resolve) => {
        releaseSwitched = resolve;
      });
      setSelectorHook = () => switchedPaused;
      const staleEdit = instance.setSelector({ time: 0 });
      const prevGeneration = useAppStore.getState().projectGeneration;
      useAppStore.setState({ projectGeneration: prevGeneration + 1 });
      releaseSwitched();
      await staleEdit;
      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        { time: { selected: 2, type: "index" } },
      );
    } finally {
      restoreFetch();
    }
  });

  it("clears a layer's error on internal update without clearing another layer's error (#4108)", async () => {
    const restoreFetch = installFetchStub(null);
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      dimensionValues = { month: [100, 200] };
      const layerA = await addZarrRasterLayer(app, { url: STORE_URL, variable: "a" });
      await new Promise((resolve) => setTimeout(resolve, 40));

      dimensionValues = { month: [3, 4] };
      const layerB = await addZarrRasterLayer(app, { url: STORE_URL, variable: "b" });
      await new Promise((resolve) => setTimeout(resolve, 40));

      const instanceA = controlInstance!.getLayersMap().get(layerA) as {
        setSelector: (selector: ZarrLayerSelector) => Promise<void>;
      };
      const instanceB = controlInstance!.getLayersMap().get(layerB) as {
        setSelector: (selector: ZarrLayerSelector) => Promise<void>;
      };

      // Broadcast { month: 3 }: A rejects, B succeeds; A's error must remain visible.
      await assert.rejects(() => instanceA.setSelector({ month: 3 }), /3/);
      await instanceB.setSelector({ month: 3 });
      assert.match(controlInstance!._state.error ?? "", /3/);

      // Removing unrelated layer B clears the control's banner inside
      // removeLayer, so cleanup must restore A's surviving error banner.
      controlInstance!.removeLayer(layerB);
      assert.match(controlInstance!._state.error ?? "", /3/);

      // Fixing A via setZarrLayerSelector clears A's error banner.
      assert.equal(await setZarrLayerSelector(layerA, { month: 100 }), true);
      assert.equal(controlInstance!._state.error, null);
    } finally {
      console.warn = originalWarn;
      restoreFetch();
    }
  });

  it("orders a queued coordinate-waiting edit behind a newer explicit-index update (#4108)", async () => {
    dimensionValues = { time: [100, 200, 300], lat: [0, 1], lon: [0, 1] };
    let releaseMetadata!: () => void;
    const metadataGate = new Promise<void>((resolve) => {
      releaseMetadata = resolve;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      await metadataGate;
      if (String(input) === `${STORE_URL}/.zmetadata`) {
        return {
          ok: true,
          json: async () => ({
            metadata: { "time/.zattrs": { units: "days since 2020-01-01" } },
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;
    try {
      const id = await addZarrRasterLayer(app, { url: STORE_URL, variable: "sst" });
      const instance = controlInstance!.getLayersMap().get(id) as {
        setSelector: (selector: ZarrLayerSelector) => Promise<void>;
      };

      // Older live edit waits on dimension context while a newer explicit-index
      // update skips the wait and commits index 2 immediately.
      const queuedLiveEdit = instance.setSelector({ time: 1 });
      assert.equal(await setZarrLayerSelector(id, { time: { selected: 2, type: "index" } }), true);
      releaseMetadata();
      await queuedLiveEdit;

      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        { time: { selected: 2, type: "index" } },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects unknown dimension keys against dimIndices without saving them (#4108)", async () => {
    instanceShape = "partialRegionRenderer";
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "air",
        store: nativeTimeReader({ units: "days since 2020-01-01" }),
      });
      assert.ok(await waitForAdapter(id));
      const instance = controlInstance!.getLayersMap().get(id) as {
        setSelector: (selector: ZarrLayerSelector) => Promise<void>;
      };

      assert.equal(await setZarrLayerSelector(id, { month: 1 }), false);
      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        {},
      );
      await assert.rejects(() => instance.setSelector({ month: 1 }), /month/);
      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        {},
      );

      // A rejected edit while a valid renderer update is in flight must not
      // prevent the valid update from saving its selector when it completes.
      let releaseValid!: () => void;
      const validPaused = new Promise<void>((resolve) => {
        releaseValid = resolve;
      });
      setSelectorHook = () => validPaused;
      const validPromise = setZarrLayerSelector(id, { time: { selected: 1, type: "index" } });
      assert.equal(await setZarrLayerSelector(id, { month: 1 }), false);
      releaseValid();
      assert.equal(await validPromise, true);
      assert.deepEqual(
        useAppStore.getState().layers.find((item) => item.id === id)?.source.selector,
        { time: { selected: 1, type: "index" } },
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  it("rejects adapter.setTime when a blocking selector prevents applying the step (#4108)", async () => {
    dimensionValues = { time: [0, 1, 2], band: ["prec", "tavg"] };
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "climate",
        selector: { band: "nonexistent" },
      });
      const adapter = await waitForAdapter(id);
      assert.ok(adapter);
      await assert.rejects(async () => {
        await adapter.setTime(new Date(Date.UTC(2020, 0, 2)));
      }, /Could not apply Zarr time selector/);
    } finally {
      console.warn = originalWarn;
      restoreFetch();
    }
  });

  it("drops the adapter when the layer is removed", async () => {
    const restoreFetch = installFetchStub({ units: "days since 2020-01-01" });
    try {
      const id = await addZarrRasterLayer(app, {
        url: STORE_URL,
        variable: "t2m",
      });
      assert.ok(await waitForAdapter(id));
      useAppStore.getState().removeLayer(id);
      assert.equal(getTemporalLayerAdapter(id), undefined);
    } finally {
      restoreFetch();
    }
  });
});

it("binds an Icechunk repository a plugin added to the Time Slider (#3831)", async () => {
  const previousRenderer = useAppStore.getState().primaryRenderer;
  useAppStore.setState({ primaryRenderer: "arcgis" });
  const base = nativeTimeReader();
  // The CF units live only in the repository, so binding proves they were read through it.
  const reader = {
    get: async (key: string) =>
      key === "/time/.zattrs"
        ? new TextEncoder().encode(
            JSON.stringify({ _ARRAY_DIMENSIONS: ["time"], units: "days since 2020-01-01" }),
          )
        : base.get(key),
  };
  await shareRepositoryOpen(
    repositoryKey("https://example.org/plugin-repo", "main"),
    async () => reader,
  );
  try {
    const id = await addZarrRasterLayer(
      { ...app, getMapRenderer: () => "arcgis" },
      { url: "https://example.org/plugin-repo", variable: "air", icechunk: {} },
    );
    assert.equal(getZarrStore(id), reader, "the repository reader backs the layer");
    assert.equal(
      useAppStore.getState().layers.find((layer) => layer.id === id)?.source.url,
      "https://example.org/plugin-repo#icechunk=main",
    );
    assert.ok(await waitForAdapter(id), "expected the Time Slider to bind the repository's axis");
  } finally {
    useAppStore.setState({ primaryRenderer: previousRenderer });
  }
});
