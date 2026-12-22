import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  canSaveLayerToLibrary,
  captureLayerLibraryEntry,
  DEFAULT_LAYER_STYLE,
  DEPLOYMENT_LAYER_LIBRARY_ID_PREFIX,
  LAYER_LIBRARY_BUNDLE_TYPE,
  LAYER_LIBRARY_BUNDLE_VERSION,
  parseLayerLibrary,
  planLayerLibraryAdd,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { GeoLibreAppAPI } from "@geolibre/plugins";
import {
  __setComponentsModuleLoaderForTests,
  type ComponentsModules,
  ZARR_SOURCE_KIND,
} from "../packages/plugins/src/plugins/maplibre-components.ts";
import { tileRequestHeadersFor } from "@geolibre/map/tile-request-headers";
import { zarrRequestHeaders } from "@geolibre/map/zarr-source";
import { addLayerFromLibraryEntry } from "../apps/geolibre-desktop/src/lib/add-library-layer";
import { teardownZarrControl } from "../packages/plugins/src/plugins/components/zarr";
import {
  policyEnvOverlay,
  setDeploymentPolicy,
  setGroupDeploymentPolicy,
} from "../apps/geolibre-desktop/src/lib/deployment-env";
import { resolveDeploymentPolicy } from "../apps/geolibre-desktop/src/lib/deployment-policy";
import {
  __resetDeploymentLayerLibraryForTests,
  loadDeploymentLayerLibrary,
  parseDeploymentLayerLibraryBundle,
  resolveDeploymentLayerLibraryUrl,
  waitForDeploymentLayerLibrary,
} from "../apps/geolibre-desktop/src/lib/deployment-layer-library";
import {
  canRestoreLibraryLayer,
  restoreLibraryLayer,
} from "../apps/geolibre-desktop/src/lib/restore-library-layer";

const SAMPLE_BUNDLE = {
  type: LAYER_LIBRARY_BUNDLE_TYPE,
  version: LAYER_LIBRARY_BUNDLE_VERSION,
  entries: [
    {
      id: "protected-areas",
      name: "Protected areas",
      layerType: "pmtiles",
      source: {
        type: "vector",
        tileType: "vector",
        url: "https://tiles.example.org/protected-areas.pmtiles",
        sourceLayers: ["protected_areas"],
      },
      style: { fillColor: "#2e7d32", fillOpacity: 0.25, strokeWidth: 1.5 },
      opacity: 1,
      metadata: {
        sourceKind: "pmtiles-url",
        tileType: "vector",
        sourceLayers: ["protected_areas"],
      },
      capabilities: { create: false, update: false, delete: false, export: false },
    },
    {
      id: "surface-temperature",
      name: "Surface temperature",
      layerType: "zarr",
      source: {
        type: "raster",
        url: "https://data.example.org/climate/surface-temperature.zarr",
        variable: "t2m",
        selector: { time: { selected: 0, type: "index" } },
        clim: [250, 320],
        colormap: ["#313695", "#a50026"],
      },
      opacity: 0.8,
      metadata: { sourceKind: ZARR_SOURCE_KIND, paintMode: "plugin" },
      capabilities: { export: false },
    },
  ],
};

afterEach(() => {
  __resetDeploymentLayerLibraryForTests();
  setDeploymentPolicy(null);
  useAppStore.getState().setDeploymentLayerLibrary([], "idle", null);
  useAppStore.getState().setLayerLibrary([]);
  useAppStore.setState({ layers: [] });
});

describe("deployment Layer Library policy and loader (#4242)", () => {
  it("parses layerLibrary.url in deployment policy and exposes VITE_GEOLIBRE_LAYER_LIBRARY_URL", () => {
    const policy = resolveDeploymentPolicy({
      version: 1,
      layerLibrary: { url: "/layers/library.json" },
    });
    assert.deepEqual(policy?.layerLibrary, { url: "/layers/library.json" });
    assert.equal(policyEnvOverlay(policy).VITE_GEOLIBRE_LAYER_LIBRARY_URL, "/layers/library.json");
  });

  it("prefixes deployment entry ids and accepts empty bundles", () => {
    const entries = parseDeploymentLayerLibraryBundle(JSON.stringify(SAMPLE_BUNDLE));
    assert.deepEqual(
      entries.map((entry) => entry.id),
      [
        `${DEPLOYMENT_LAYER_LIBRARY_ID_PREFIX}protected-areas`,
        `${DEPLOYMENT_LAYER_LIBRARY_ID_PREFIX}surface-temperature`,
      ],
    );
    const empty = parseDeploymentLayerLibraryBundle(
      JSON.stringify({
        type: LAYER_LIBRARY_BUNDLE_TYPE,
        version: LAYER_LIBRARY_BUNDLE_VERSION,
        entries: [],
      }),
    );
    assert.deepEqual(empty, []);
  });

  it("loads deployment entries into deploymentLayerLibrary without touching user layerLibrary", async () => {
    useAppStore.getState().setLayerLibrary([
      {
        id: "user-1",
        name: "User layer",
        addedAt: "2026-12-21T00:00:00Z",
        layerType: "geojson",
        source: { data: "https://example.org/user.geojson" },
        style: { ...DEFAULT_LAYER_STYLE },
        opacity: 1,
        metadata: {},
      },
    ]);

    const loaded = await loadDeploymentLayerLibrary({
      url: "https://example.org/layers/library.json",
      fetchImpl: async () =>
        new Response(JSON.stringify(SAMPLE_BUNDLE), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    assert.equal(loaded.length, 2);
    const state = useAppStore.getState();
    assert.equal(state.deploymentLayerLibraryStatus, "loaded");
    assert.equal(state.deploymentLayerLibraryError, null);
    assert.equal(state.deploymentLayerLibrary.length, 2);
    // User library is completely untouched.
    assert.deepEqual(
      state.layerLibrary.map((e) => e.id),
      ["user-1"],
    );
  });

  it("records error status without throwing when the bundle fetch or parse fails", async () => {
    const loaded = await loadDeploymentLayerLibrary({
      url: "https://example.org/layers/missing.json",
      fetchImpl: async () => new Response("not found", { status: 404, statusText: "Not Found" }),
    });
    assert.deepEqual(loaded, []);
    const state = useAppStore.getState();
    assert.equal(state.deploymentLayerLibraryStatus, "error");
    assert.match(state.deploymentLayerLibraryError ?? "", /404/);
    assert.deepEqual(state.deploymentLayerLibrary, []);
  });

  it("waits on an in-flight load via waitForDeploymentLayerLibrary", async () => {
    setDeploymentPolicy({
      version: 1,
      layerLibrary: { url: "https://example.org/layers/deferred.json" },
    });
    let resolveFetch!: (response: Response) => void;
    const pending = loadDeploymentLayerLibrary({
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    });
    assert.equal(useAppStore.getState().deploymentLayerLibraryStatus, "loading");

    const waiting = waitForDeploymentLayerLibrary();
    resolveFetch(new Response(JSON.stringify(SAMPLE_BUNDLE), { status: 200 }));
    await Promise.all([pending, waiting]);
    assert.equal(useAppStore.getState().deploymentLayerLibraryStatus, "loaded");
    assert.equal(useAppStore.getState().deploymentLayerLibrary.length, 2);
  });

  it("drops the previous policy's entries at once, and waits for the load that replaces it", async () => {
    const realFetch = globalThis.fetch;
    const pending = new Map<string, (response: Response) => void>();
    globalThis.fetch = ((url: string) =>
      new Promise<Response>((resolve) => pending.set(url, resolve))) as typeof fetch;
    const useBundle = (name: string) =>
      setDeploymentPolicy({
        version: 1,
        layerLibrary: { url: `https://example.org/layers/${name}.json` },
      });
    const respond = (name: string, entries: unknown[]) =>
      pending.get(`https://example.org/layers/${name}.json`)?.(
        new Response(JSON.stringify({ ...SAMPLE_BUNDLE, entries })),
      );
    try {
      useBundle("a");
      let settled = false;
      const waiting = waitForDeploymentLayerLibrary().then(() => {
        settled = true;
      });
      // Policy B replaces A while the caller still waits for A.
      useBundle("b");
      const loadB = loadDeploymentLayerLibrary();
      respond("a", SAMPLE_BUNDLE.entries);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(settled, false);
      respond("b", SAMPLE_BUNDLE.entries.slice(0, 1));
      await Promise.all([waiting, loadB]);
      assert.equal(useAppStore.getState().deploymentLayerLibrary.length, 1);

      // A reload of the same bundle keeps the rows; another bundle clears them.
      const reload = loadDeploymentLayerLibrary();
      assert.equal(useAppStore.getState().deploymentLayerLibrary.length, 1);
      respond("b", SAMPLE_BUNDLE.entries.slice(0, 1));
      await reload;
      useBundle("c");
      const loadC = loadDeploymentLayerLibrary();
      assert.deepEqual(useAppStore.getState().deploymentLayerLibrary, []);
      respond("c", []);
      await loadC;
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("keeps an imported entry out of the deployment id namespace", () => {
    const entry = { ...SAMPLE_BUNDLE.entries[0], id: "deployment:protected-areas" };
    const imported = parseLayerLibrary(JSON.stringify({ ...SAMPLE_BUNDLE, entries: [entry] }));
    assert.deepEqual(
      imported.map((item) => item.id),
      ["user:deployment:protected-areas"],
    );

    // The rewritten id must not land on one the library already has.
    const both = [entry, { ...entry, id: "user:deployment:protected-areas" }];
    assert.deepEqual(
      parseLayerLibrary(JSON.stringify(both)).map((item) => item.id),
      ["user:user:deployment:protected-areas", "user:deployment:protected-areas"],
    );
  });

  it("refuses entries that refer to local files", () => {
    const [remote] = SAMPLE_BUNDLE.entries;
    const geojson = {
      type: "FeatureCollection",
      features: [{ type: "Feature", geometry: null, properties: { source: "file:///data/a.shp" } }],
    };
    const path = "/home/user/private.geojson";
    const pathOnly = { name: "x", layerType: "geojson", source: { type: "geojson" } };
    const withUrl = (id: string, url: string) => ({
      ...remote,
      id,
      source: { ...remote.source, url },
    });
    const idsOf = (entries: unknown[]) =>
      parseDeploymentLayerLibraryBundle(JSON.stringify(entries)).map((entry) =>
        entry.id.slice(DEPLOYMENT_LAYER_LIBRARY_ID_PREFIX.length),
      );
    const realWarn = console.warn;
    console.warn = () => {};
    try {
      // Nothing but a path to load from, in each form the restore passes read.
      assert.deepEqual(
        idsOf([
          { ...pathOnly, id: "needs-file", sourcePath: path, needsLocalFile: true },
          {
            ...pathOnly,
            id: "reloadable",
            sourcePath: path,
            metadata: { localFileReloadable: true },
          },
          {
            ...pathOnly,
            id: "raster",
            layerType: "raster",
            metadata: { localFilePath: "/home/user/private.tif" },
          },
        ]),
        [],
      );

      const local = [
        "file:///home/user/a.pmtiles",
        "file:home/user/a.pmtiles",
        "content://com.android.externalstorage.documents/document/primary%3Aa.pmtiles",
        " fi\nle:///home/user/a.pmtiles",
        "C:\\data\\a.pmtiles",
        "\\\\server\\share\\a.pmtiles",
        "asset://localhost/%2Fhome%2Fuser%2Fa.pmtiles",
        "mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fhome%2Fuser%2Fa.mbtiles",
        "geolibre-native-mbtiles://tile/{z}/{x}/{y}?path=%2Fhome%2Fuser%2Fa.mbtiles",
        "pmtiles://local-pmtiles://localhost/file?path=%2Fhome%2Fuser%2Fa.pmtiles",
        "pmtiles://http://local-pmtiles.localhost/file?path=C%3A%2Fa.pmtiles",
        "http://local-%70mtiles.localhost/file?path=C%3A%2Fa.pmtiles",
        "http://user@LOCAL-pmtiles.localhost:80/file?path=C%3A%2Fa.pmtiles",
        "http:\\\\local-cog.localhost/file?path=C%3A%2Fa.tif",
        "http://{s}.localhost/file?path=C%3A%2Fa.pmtiles",
      ];
      assert.deepEqual(idsOf(local.map((url, index) => withUrl(`local-${index}`, url))), []);
      const tiles = { ...remote, id: "tiles", source: { type: "raster", tiles: [local[5]] } };
      assert.deepEqual(idsOf([tiles]), []);

      // Remote entries stay, and so does one that embeds what the path held.
      assert.deepEqual(
        idsOf([
          remote,
          withUrl("tiler", "https://tiles.example.org/cog?url=file:///data/a.tif"),
          withUrl("loopback", "http://localhost:8080/a.pmtiles"),
          withUrl("dev-host", "http://tiles.localhost:8080/{z}/{x}/{y}.png"),
          withUrl("relative", "/layers/a.pmtiles"),
          { ...remote, id: "label", metadata: { attribution: "Asset: Esri", note: "File: a.tif" } },
        ]),
        ["protected-areas", "tiler", "loopback", "dev-host", "relative", "label"],
      );
      const [embedded] = parseDeploymentLayerLibraryBundle(
        JSON.stringify([
          {
            ...pathOnly,
            id: "embedded",
            geojson,
            sourcePath: path,
            metadata: { localFileReloadable: true },
          },
        ]),
      );
      assert.equal(embedded.geojson?.features.length, 1);
      assert.equal(embedded.sourcePath, undefined);
      assert.equal(embedded.metadata.localFileReloadable, undefined);

      // The desktop app reads a URL without a scheme from disk.
      const scope = globalThis as { window?: unknown };
      const realWindow = scope.window;
      scope.window = { __TAURI_INTERNALS__: {} };
      try {
        assert.deepEqual(
          idsOf([
            remote,
            withUrl("absolute", "/home/user/a.pmtiles"),
            withUrl("wrapped", "pmtiles:///home/user/a.pmtiles"),
            withUrl("relative", "data/a.pmtiles"),
          ]),
          ["protected-areas"],
        );
      } finally {
        scope.window = realWindow;
      }
    } finally {
      console.warn = realWarn;
    }

    // The user's own imported bundle keeps its local entry.
    const own = [{ ...pathOnly, id: "own", sourcePath: path, needsLocalFile: true }];
    assert.equal(parseLayerLibrary(JSON.stringify(own))[0].needsLocalFile, true);
  });

  it("offers no startup library under a group policy that names none", () => {
    const scope = globalThis as { window?: unknown };
    const realWindow = scope.window;
    scope.window = {
      __GEOLIBRE_DEPLOYMENT_ENV__: { VITE_GEOLIBRE_LAYER_LIBRARY_URL: "https://a.example/l.json" },
    };
    try {
      assert.equal(resolveDeploymentLayerLibraryUrl(), "https://a.example/l.json");
      setGroupDeploymentPolicy({ version: 1 });
      assert.equal(resolveDeploymentLayerLibraryUrl(), null);
    } finally {
      setGroupDeploymentPolicy(null);
      scope.window = realWindow;
    }
  });
});

/** A Zarr control that records its adds and answers each with a new layer id. */
function stubZarrControl() {
  const addCalls: { url?: string; variable?: string }[] = [];
  class StubZarrControl {
    private handlers = new Map<string, Set<(e: unknown) => void>>();
    private layers = new Map<string, unknown>();
    on(event: string, fn: (e: unknown) => void) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(fn);
    }
    off(event: string, fn: (e: unknown) => void) {
      this.handlers.get(event)?.delete(fn);
    }
    hide() {}
    getLayersMap() {
      return this.layers;
    }
    setLayerOpacity() {}
    setLayerVisibility() {}
    removeLayer(id?: string) {
      if (id) this.layers.delete(id);
    }
    async addLayer(url?: string, variable?: string) {
      addCalls.push({ url, variable });
      const id = `zarr-layer-restored-${addCalls.length}`;
      this.layers.set(id, { id });
      for (const fn of this.handlers.get("layeradd") ?? []) {
        fn({
          layerId: id,
          url,
          state: {
            layers: [
              {
                id,
                url: url ?? "",
                variable: variable ?? "",
                colormap: ["#313695", "#a50026"],
                clim: [-2, 32],
                opacity: 0.85,
                selector: {},
              },
            ],
          },
        });
      }
    }
  }
  return { addCalls, StubZarrControl };
}

describe("Layer Library request headers (#4242)", () => {
  it("never sends a plugin's headers to a plain HTTP archive", async () => {
    const app = {} as GeoLibreAppAPI;
    const headers = { Authorization: "Bearer tok" };
    const [entry] = parseDeploymentLayerLibraryBundle(JSON.stringify(SAMPLE_BUNDLE));
    const at = (url: string) => ({ ...entry, source: { ...entry.source, url } });
    const insecure = "http://tiles.example.org/a.pmtiles";
    await assert.rejects(addLayerFromLibraryEntry(at(insecure), app, { headers }), /https:/);
    assert.equal(tileRequestHeadersFor(insecure), undefined);
    assert.equal(useAppStore.getState().layers.length, 0);

    const loopback = "http://localhost:8080/a.pmtiles";
    await addLayerFromLibraryEntry(at(loopback), app, { headers });
    assert.deepEqual(tileRequestHeadersFor(loopback), headers);
  });
});

describe("Zarr Layer Library restore (#4242)", () => {
  it("recognizes Zarr layers as saveable/restorable and invokes restoreZarrLayers", async () => {
    const zarrLayer: GeoLibreLayer = {
      id: "zarr-layer-0",
      name: "NOAA SST",
      type: "zarr",
      source: {
        type: "raster",
        url: "https://data.source.coop/opengeos/data/zarr/noaa-oisst-v2-monthly.zarr",
        variable: "sst",
        selector: {},
        clim: [-2, 32],
        colormap: ["#313695", "#a50026"],
      },
      visible: true,
      opacity: 0.85,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: {
        externalNativeLayer: true,
        nativeLayerIds: ["zarr-layer-0"],
        paintMode: "plugin",
        sourceKind: ZARR_SOURCE_KIND,
      },
    };

    assert.equal(canRestoreLibraryLayer(zarrLayer), true);
    assert.equal(
      canSaveLayerToLibrary(zarrLayer, { canRestoreControlPainted: canRestoreLibraryLayer }),
      true,
    );

    const captured = captureLayerLibraryEntry(zarrLayer, {
      id: "entry-sst",
      addedAt: "2026-12-21T00:00:00Z",
    });
    assert.equal(captured.ok, true);
    if (!captured.ok) return;

    const planned = planLayerLibraryAdd(captured.entry, { id: "readded-sst" });
    assert.equal(planned.kind, "layer");
    if (planned.kind !== "layer") return;
    useAppStore.getState().addLayer(planned.layer);

    const { addCalls, StubZarrControl } = stubZarrControl();
    const fakeApp = {
      addMapControl: () => true,
      removeMapControl: () => {},
      getMap: () => null,
    } as unknown as GeoLibreAppAPI;

    teardownZarrControl(fakeApp);
    __setComponentsModuleLoaderForTests(
      (): Promise<ComponentsModules> =>
        Promise.resolve([
          { ZarrLayerControl: StubZarrControl } as unknown as NonNullable<ComponentsModules[0]>,
          null,
        ]),
    );
    try {
      await restoreLibraryLayer(planned.layer, fakeApp);
      assert.deepEqual(addCalls, [
        {
          url: "https://data.source.coop/opengeos/data/zarr/noaa-oisst-v2-monthly.zarr",
          variable: "sst",
        },
      ]);
      // Placeholder layer was swapped for the live control layer id.
      assert.ok(
        useAppStore.getState().layers.some((layer) => layer.id === "zarr-layer-restored-1"),
      );
    } finally {
      teardownZarrControl(fakeApp);
    }
  });

  it("gives each of two concurrent adds of one Zarr entry its own live layer id", async () => {
    const { StubZarrControl } = stubZarrControl();
    const fakeApp = {
      addMapControl: () => true,
      removeMapControl: () => {},
      getMap: () => null,
    } as unknown as GeoLibreAppAPI;
    const entry = parseDeploymentLayerLibraryBundle(JSON.stringify(SAMPLE_BUNDLE))[1];
    const placeholderIds: string[] = [];
    const unsubscribe = useAppStore.subscribe(({ layers }) => {
      for (const { id } of layers) if (!id.startsWith("zarr-layer")) placeholderIds.push(id);
    });

    teardownZarrControl(fakeApp);
    __setComponentsModuleLoaderForTests(
      (): Promise<ComponentsModules> =>
        Promise.resolve([
          { ZarrLayerControl: StubZarrControl } as unknown as NonNullable<ComponentsModules[0]>,
          null,
        ]),
    );
    try {
      const headers = { Authorization: "Bearer tok" };
      const [first, second] = await Promise.all([
        addLayerFromLibraryEntry(entry, fakeApp, { headers }),
        addLayerFromLibraryEntry(entry, fakeApp, { headers }),
      ]);
      assert.deepEqual(
        [first.layerId, second.layerId],
        ["zarr-layer-restored-1", "zarr-layer-restored-2"],
      );
      // The headers follow the live layer and leave the placeholder.
      assert.deepEqual(zarrRequestHeaders({ id: first.layerId, source: {} }), headers);
      assert.ok(placeholderIds.length > 0);
      for (const id of placeholderIds) {
        assert.equal(zarrRequestHeaders({ id, source: {} }), undefined);
      }

      const insecure = { ...entry, source: { ...entry.source, url: "http://example.org/a.zarr" } };
      await assert.rejects(addLayerFromLibraryEntry(insecure, fakeApp, { headers }), /HTTPS/);
    } finally {
      unsubscribe();
      teardownZarrControl(fakeApp);
    }
  });
});
