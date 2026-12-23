import assert from "node:assert/strict";
import { beforeEach, describe, it, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  DEFAULT_LAYER_STYLE,
  createEmptyProject,
  parseProject,
  serializeProject,
  useAppStore,
  type GeoLibreLayer,
  type LayerStyle,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { Window } from "happy-dom";
import type { GeoLibreAppAPI, GeoLibreRightPanelRegistration } from "../packages/plugins/src/types";
import {
  createGeoLensPlugin,
  DEFAULT_GEOLENS_LABELS as labels,
  GEOLENS_PLUGIN_ID,
} from "../packages/plugins/src/plugins/maplibre-geolens";
import {
  fetchPublishCapabilities,
  parseManifestResponse,
  type GeoLensFetch,
  type GeoLensHttpResponse,
  type GeoLensManifestRequest,
} from "../packages/plugins/src/plugins/geolens-api";
import type { GeoLensProjectState } from "../packages/plugins/src/plugins/geolens-project-state";
import {
  buildGeoLensManifest,
  geoJsonForUpload,
  GeoLensPublishUnknownOutcomeError,
  mapLayerKey,
  matchBasemap,
  planGeoLensPublish,
  publicationIntent,
  resetGeoLensPublishCache,
  runGeoLensPublish,
  sha256Hex,
  sha256HexPortable,
  type GeoLensPublishInput,
} from "../packages/plugins/src/plugins/geolens-publish";

const SERVER = "https://datasets.example.org";

function style(patch: Partial<LayerStyle> = {}): LayerStyle {
  return { ...DEFAULT_LAYER_STYLE, ...patch };
}

const points: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "A", pop: 10, kind: "x", secret: "s", __geolibre_fid: 1 },
      geometry: { type: "Point", coordinates: [-84, 35.9] },
    },
    {
      type: "Feature",
      properties: { name: "B", pop: 50, kind: "y", secret: "t", __geolibre_fid: 2 },
      geometry: { type: "Point", coordinates: [-83.9, 36] },
    },
  ],
};

const polygons: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { zone: "a" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    },
  ],
};

function layer(patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: "layer-1",
    name: "Cities",
    type: "geojson",
    source: {},
    visible: true,
    opacity: 1,
    style: style(),
    metadata: {},
    geojson: points,
    ...patch,
  };
}

function input(patch: Partial<GeoLensPublishInput> = {}): GeoLensPublishInput {
  let n = 0;
  return {
    serverUrl: SERVER,
    layers: [layer()],
    layerGroups: [],
    mapView: { center: [-84, 36], zoom: 8, bearing: 0, pitch: 0 },
    basemapStyleUrl: "https://tiles.openfreemap.org/styles/positron",
    basemapVisible: true,
    serverBasemaps: [{ id: "openfreemap-positron" }, { id: "openfreemap-dark" }],
    state: { serverUrl: "", mapKey: null, layerKeys: {} },
    newKey: (prefix) => `${prefix}-k${++n}`,
    ...patch,
  };
}

describe("planGeoLensPublish", () => {
  it("classifies each layer type", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({ id: "pts" }),
          layer({
            id: "cog",
            type: "cog",
            geojson: undefined,
            source: { url: "https://x.org/a.tif" },
            metadata: { rasterSource: "url" },
          }),
          layer({
            id: "local",
            type: "cog",
            geojson: undefined,
            source: {},
            metadata: { rasterSource: "file" },
          }),
          layer({ id: "xyz", type: "xyz", geojson: undefined }),
          layer({ id: "tiles", type: "3d-tiles", geojson: undefined }),
          layer({
            id: "empty",
            type: "geojson",
            geojson: { type: "FeatureCollection", features: [] },
          }),
        ],
      }),
    );
    const byId = Object.fromEntries(plan.entries.map((e) => [e.layerId, e]));
    assert.equal(byId.pts.status, "publishable");
    assert.deepEqual(byId.pts.source, { kind: "upload" });
    assert.equal(byId.cog.status, "publishable");
    assert.deepEqual(byId.cog.source, { kind: "url", url: "https://x.org/a.tif" });
    assert.equal(byId.local.status, "unsupported");
    assert.equal(byId.local.losses[0].kind, "local_raster");
    assert.equal(byId.xyz.status, "external");
    assert.equal(byId.tiles.status, "unsupported");
    assert.equal(byId.empty.losses[0].kind, "no_features");
  });

  it("lists layers top of the stack first", () => {
    const plan = planGeoLensPublish(
      input({ layers: [layer({ id: "bottom" }), layer({ id: "top" })] }),
    );
    assert.deepEqual(
      plan.entries.map((e) => e.layerId),
      ["top", "bottom"],
    );
  });

  it("reuses saved keys on the same server and starts over on another", () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-saved",
      layerKeys: { "layer-1": "geolibre-saved" },
    };
    const same = planGeoLensPublish(input({ state }));
    assert.equal(same.mapKey, "geolibre-map-saved");
    assert.equal(same.entries[0].datasetKey, "geolibre-saved");
    assert.deepEqual(same.previous, state);

    const other = planGeoLensPublish(input({ state, serverUrl: "https://other.example.org" }));
    assert.equal(other.mapKey, "geolibre-map-k1");
    assert.equal(other.entries[0].datasetKey, "geolibre-k2");
    assert.equal(other.previous, null);
  });

  it("references a dataset that came from the same server instead of uploading it", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            type: "vector-tiles",
            geojson: undefined,
            metadata: {
              sourceKind: "geolens-vector-tiles",
              geolensBaseUrl: `${SERVER}/`,
              geolensDatasetId: "d-1",
              geometryType: "line",
            },
          }),
        ],
      }),
    );
    const entry = plan.entries[0];
    assert.deepEqual(entry.source, { kind: "dataset", datasetId: "d-1" });
    assert.equal(entry.datasetKey, null);
    assert.ok("line-color" in entry.mapLayer!.paint!);
  });

  it("converts a categorized style to paint plus categorical metadata", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            opacity: 0.6,
            style: style({
              vectorStyleMode: "categorized",
              vectorStyleProperty: "kind",
              vectorStyleStops: [
                { value: "x", color: "#ff0000", label: "Ex" },
                { value: "y", color: "#00ff00" },
              ],
            }),
          }),
        ],
      }),
    );
    const mapLayer = plan.entries[0].mapLayer!;
    assert.equal(mapLayer.opacity, 0.6);
    // Paint is compiled at full opacity; GeoLens applies the layer opacity.
    assert.equal(mapLayer.paint!["circle-opacity"], DEFAULT_LAYER_STYLE.fillOpacity);
    assert.deepEqual(mapLayer.paint!["circle-color"], [
      "match",
      ["to-string", ["get", "kind"]],
      "x",
      "#ff0000",
      "y",
      "#00ff00",
      DEFAULT_LAYER_STYLE.fillColor,
    ]);
    assert.deepEqual(mapLayer.style_config, {
      mode: "categorical",
      column: "kind",
      ramp: "custom",
      categories: [
        { value: "x", color: "#ff0000", label: "Ex" },
        { value: "y", color: "#00ff00", label: "y" },
      ],
    });
  });

  it("converts graduated stops to GeoLens breaks and colors", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            style: style({
              vectorStyleMode: "graduated",
              vectorStyleProperty: "pop",
              vectorStyleStops: [
                { value: 0, color: "#000001" },
                { value: 20, color: "#000002" },
                { value: 40, color: "#000003" },
              ],
            }),
          }),
        ],
      }),
    );
    const config = plan.entries[0].mapLayer!.style_config!;
    assert.equal(config.mode, "graduated");
    assert.deepEqual(config.breaks, [20, 40]);
    assert.deepEqual(config.colors, ["#000001", "#000002", "#000003"]);
  });

  it("turns single-property equality rules into categories", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            style: style({
              vectorStyleMode: "rule-based",
              vectorRules: [
                {
                  id: "r1",
                  label: "X",
                  filter: '["==", ["get", "kind"], "x"]',
                  color: "#111111",
                  isElse: false,
                },
                {
                  id: "r2",
                  label: "Y",
                  filter: '["==", ["get", "kind"], "y"]',
                  color: "#222222",
                  isElse: false,
                },
              ],
            }),
          }),
        ],
      }),
    );
    const entry = plan.entries[0];
    assert.equal(entry.mapLayer!.style_config!.mode, "categorical");
    assert.equal(entry.status, "publishable");
  });

  it("reports other rules as an expression", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            style: style({
              vectorStyleMode: "rule-based",
              vectorRules: [
                {
                  id: "r1",
                  label: "Big",
                  filter: '[">", ["get", "pop"], 20]',
                  color: "#111111",
                  isElse: false,
                },
              ],
            }),
          }),
        ],
      }),
    );
    const entry = plan.entries[0];
    assert.equal(entry.status, "lossy");
    assert.ok(entry.losses.some((l) => l.kind === "rule_style"));
  });

  it("maps heatmap, cluster and labels", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            id: "heat",
            style: style({ pointRenderer: "heatmap", heatmapWeightProperty: "pop" }),
          }),
          layer({
            id: "cluster",
            style: style({
              pointRenderer: "cluster",
              labels: {
                ...DEFAULT_LAYER_STYLE.labels,
                enabled: true,
                field: "name",
                anchor: "top",
                rotation: 15,
              },
            }),
          }),
        ],
      }),
    );
    const byId = Object.fromEntries(plan.entries.map((e) => [e.layerId, e]));
    assert.equal(byId.heat.mapLayer!.style_config!.render_mode, "heatmap");
    assert.ok("heatmap-color" in byId.heat.mapLayer!.paint!);
    const cluster = byId.cluster.mapLayer!;
    assert.equal(cluster.style_config!.render_mode, "cluster");
    assert.equal(cluster.label_config!.column, "name");
    assert.equal(cluster.label_config!.textAnchor, "top");
    assert.ok(
      byId.cluster.losses.some((l) => l.kind === "label_style" && l.detail.includes("rotation")),
    );
  });

  it("writes the polygon outline to the builder and reports fill patterns", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            geojson: polygons,
            style: style({
              strokeColor: "#123456",
              strokeWidth: 3,
              fillPattern: "hatch" as LayerStyle["fillPattern"],
            }),
          }),
        ],
      }),
    );
    const entry = plan.entries[0];
    const builder = entry.mapLayer!.style_config!.builder as Record<string, unknown>;
    assert.equal(builder.outline_color, "#123456");
    assert.equal(builder.outline_width, 3);
    assert.ok("fill-color" in entry.mapLayer!.paint!);
    assert.ok(
      entry.losses.some((l) => l.kind === "symbol_style" && l.detail.includes("fill pattern")),
    );
  });

  it("folds groups into one level of folders", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [layer({ groupId: "inner", opacity: 0.5 })],
        layerGroups: [
          { id: "outer", name: "Outer", collapsed: false, visible: true, opacity: 0.5 },
          {
            id: "inner",
            name: "Inner",
            parentId: "outer",
            collapsed: false,
            visible: false,
            opacity: 1,
          },
        ],
      }),
    );
    const entry = plan.entries[0];
    const builder = entry.mapLayer!.style_config!.builder as Record<string, unknown>;
    assert.equal(builder.folder_group_id, "outer");
    assert.equal(builder.folder_group_name, "Outer");
    assert.equal(entry.mapLayer!.visible, false);
    assert.equal(entry.mapLayer!.opacity, 0.25);
    assert.ok(entry.losses.some((l) => l.kind === "nested_group"));
  });

  it("carries the layer filter and zoom range", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            filterExpression: [">", ["get", "pop"], 20],
            style: style({ minZoom: 4, maxZoom: 12 }),
          }),
        ],
      }),
    );
    const mapLayer = plan.entries[0].mapLayer!;
    assert.deepEqual(mapLayer.filter, [">", ["get", "pop"], 20]);
    assert.equal(mapLayer.min_zoom, 4);
    assert.equal(mapLayer.max_zoom, 12);
  });
});

describe("geoJsonForUpload", () => {
  it("drops excluded fields and GeoLibre's internal properties", () => {
    const out = geoJsonForUpload(layer({ fieldVisibility: { secret: "excluded", pop: "hidden" } }));
    assert.deepEqual(out.features[0].properties, { name: "A", pop: 10, kind: "x" });
  });
});

describe("matchBasemap", () => {
  it("maps OpenFreeMap styles to the server's ids and reports the rest", () => {
    const basemaps = [{ id: "openfreemap-positron" }, { id: "openstreetmap" }];
    assert.equal(
      matchBasemap("https://tiles.openfreemap.org/styles/positron", true, basemaps).id,
      "openfreemap-positron",
    );
    const liberty = matchBasemap("https://tiles.openfreemap.org/styles/liberty", true, basemaps);
    assert.equal(liberty.id, null);
    assert.equal(liberty.loss?.kind, "basemap");
    assert.deepEqual(matchBasemap("", true, basemaps), { id: null, loss: null });
  });
});

describe("mapLayerKey", () => {
  it("derives valid, unique keys from layer ids", () => {
    const taken = new Set<string>();
    assert.equal(mapLayerKey("Layer_ABC 1", taken), "layer_abc-1");
    assert.equal(mapLayerKey("Layer_ABC 1", taken), "layer_abc-1-2");
    assert.equal(mapLayerKey("___", taken), "layer");
  });
});

describe("publicationIntent", () => {
  it("uses the last status, or the first when metadata is required", () => {
    assert.equal(publicationIntent(["draft", "ready", "published"], false), "published");
    assert.equal(publicationIntent(["draft", "ready", "published"], true), "draft");
    assert.equal(publicationIntent([], false), "published");
  });
});

describe("buildGeoLensManifest", () => {
  it("writes datasets, the map and the loss report", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [layer(), layer({ id: "x", type: "xyz", geojson: undefined, name: "Tiles" })],
        basemapStyleUrl: "https://tiles.openfreemap.org/styles/liberty",
      }),
    );
    const key = plan.entries.find((e) => e.layerId === "layer-1")!.datasetKey!;
    const manifest = buildGeoLensManifest(plan, {
      mapName: "My map",
      visibility: "private",
      intent: "published",
      dryRun: true,
      clientVersion: "1.0.0",
      sources: { [key]: { type: "vector", uri: `${key}.geojson`, format: "geojson" } },
    });
    assert.equal(manifest.manifest_version, "2");
    assert.equal(manifest.datasets.length, 1);
    assert.equal(manifest.datasets[0].visibility, "private");
    const map = manifest.maps![0];
    assert.equal(map.name, "My map");
    assert.equal(map.layers.length, 1);
    assert.equal(map.layers[0].dataset_key, key);
    assert.equal(map.basemap_style, undefined);
    const kinds = map.loss_report!.items.map((i) => i.kind).sort();
    assert.deepEqual(kinds, ["basemap", "external_layer"]);
    assert.equal(map.loss_report!.summary.external_layer, 1);
  });

  it("leaves visibility out when none is chosen, so GeoLens keeps the current level", () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries.find((e) => e.layerId === "layer-1")!.datasetKey!;
    const manifest = buildGeoLensManifest(plan, {
      mapName: "My map",
      intent: "published",
      dryRun: false,
      clientVersion: "1.0.0",
      sources: { [key]: { type: "vector", uri: "upload:job-1", format: "geojson" } },
    });
    assert.ok(!("visibility" in manifest.datasets[0]));
    assert.ok(!("visibility" in manifest.maps![0]));
    assert.ok(!("public_fallback" in manifest));
  });

  it("still sends a visibility the user picks", () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries.find((e) => e.layerId === "layer-1")!.datasetKey!;
    const manifest = buildGeoLensManifest(plan, {
      mapName: "My map",
      visibility: "internal",
      intent: "published",
      dryRun: false,
      clientVersion: "1.0.0",
      sources: { [key]: { type: "vector", uri: "upload:job-1", format: "geojson" } },
    });
    assert.equal(manifest.datasets[0].visibility, "internal");
    assert.equal(manifest.maps![0].visibility, "internal");
  });
});

// A scripted GeoLens: answers by method + path from a table of handlers.
function fakeServer(handlers: Record<string, (body: unknown, url: string) => unknown>): {
  fetchImpl: GeoLensFetch;
  calls: { method: string; path: string; body: unknown }[];
} {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchImpl: GeoLensFetch = async (url, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(url).pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ method, path, body });
    const handler =
      handlers[`${method} ${path}`] ??
      Object.entries(handlers).find(([k]) => {
        const [m, pattern] = k.split(" ");
        return m === method && pattern.endsWith("*") && path.startsWith(pattern.slice(0, -1));
      })?.[1];
    if (!handler) return { ok: false, status: 404, json: async () => ({}) };
    const out = handler(body, url);
    if (out instanceof Response) return out;
    return { ok: true, status: 200, json: async () => out } as GeoLensHttpResponse;
  };
  return { fetchImpl, calls };
}

async function publishPanel(
  t: TestContext,
  apply: (body: unknown) => unknown,
  upload: () => unknown = () => ({ job_id: "job" }),
) {
  const { fetchImpl, calls } = fakeServer({
    "GET /api/search/datasets/": () => ({ features: [] }),
    "GET /api/settings/feature-flags/": () => ({}),
    "GET /api/capabilities": () => ({ publish_contract: 2, me: { permissions: ["upload"] } }),
    "POST /api/ingest/upload": upload,
    "GET /api/jobs/job": () => ({ status: "complete", dataset_id: "cities" }),
    "POST /api/ingest/manifest/apply": apply,
  });
  const plugin = createGeoLensPlugin({ id: GEOLENS_PLUGIN_ID, name: "GeoLens", fetchImpl });
  const win = new Window();
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousStore = useAppStore.getState();
  const previousState = plugin.getProjectState?.();
  const app = {
    registerRightPanel(panel: GeoLibreRightPanelRegistration) {
      const dispose = panel.render(document.body);
      return () => dispose?.();
    },
  } as GeoLibreAppAPI;
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document });
  t.after(async () => {
    plugin.deactivate(app);
    plugin.applyProjectState?.(app, previousState);
    useAppStore.setState(previousStore);
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    await win.happyDOM.close();
  });
  const cities = layer({
    type: "vector-tiles",
    geojson: undefined,
    metadata: {
      sourceKind: "geolens-vector-tiles",
      geolensBaseUrl: SERVER,
      geolensDatasetId: "cities",
      geometryType: "point",
    },
  });
  useAppStore.setState({ projectName: "Local", layers: [cities] });
  await plugin.activate(app);
  const click = (text: string) =>
    [...document.querySelectorAll("button")].find((button) => button.textContent === text)!.click();
  const inputs = [...document.querySelectorAll("input")];
  const url = inputs.find((input) => input.placeholder === labels.baseUrlPlaceholder)!;
  const key = inputs.find((input) => input.type === "password")!;
  const connect = async (server = SERVER) => {
    if (url.value !== server || !key.value) key.value = crypto.randomUUID();
    url.value = server;
    click(labels.connect);
    // Let the injected catalog and capabilities responses settle.
    await nextTurn();
  };
  await connect();
  click(labels.publishOpen);
  const name = [...document.querySelectorAll("label")]
    .find((label) => label.textContent === labels.publishMapName)!
    .querySelector("input")!;
  const type = (value: string) => {
    name.value = value;
    name.dispatchEvent(new win.Event("input") as unknown as Event);
  };
  const publish = () => click(labels.publishRun);
  const maps = () =>
    calls
      .filter((call) => call.path === "/api/ingest/manifest/apply")
      .map((call) => (call.body as GeoLensManifestRequest).maps![0]);
  return { plugin, app, name, type, publish, maps, calls, connect };
}

function reopenMap(mapKey: string | null = "saved-map", layerKeys: Record<string, string> = {}) {
  const project = createEmptyProject();
  const link = { serverUrl: SERVER, mapKey, layerKeys };
  project.plugins = {
    activePluginIds: [GEOLENS_PLUGIN_ID],
    manifestUrls: [],
    mapControlPositions: {},
    settings: { [GEOLENS_PLUGIN_ID]: link },
  };
  const reopened = parseProject(serializeProject(project));
  useAppStore.setState((store) => ({
    projectLoadCount: store.projectLoadCount + 1,
    projectName: reopened.name,
    projectPlugins: reopened.plugins ?? null,
  }));
  return link;
}

it("says that GeoLens administrators may see a private item", async (t) => {
  await publishPanel(t, () => ({ accepted: true, maps: [], results: [] }));
  const option = [...document.querySelectorAll("option")].find((o) => o.value === "private")!;
  assert.match(option.textContent!, /admins may have access/);
  assert.doesNotMatch(option.textContent!, /only you/i);
});

it("clears the earlier outcome when a publish is refused for a blank name", async (t) => {
  const panel = await publishPanel(t, (body) => ({
    accepted: true,
    results: [],
    maps: [
      {
        map_key: (body as GeoLensManifestRequest).maps![0].key,
        action: "create",
        map_id: "m",
        messages: [],
      },
    ],
  }));
  panel.plugin.applyProjectState?.(panel.app, reopenMap());
  panel.type("City parks");
  panel.publish();
  const statuses = () => [...document.querySelectorAll("[role=status]")].map((e) => e.textContent);
  await t.waitFor(() => assert.ok(statuses().includes(labels.publishDone)));
  panel.type(" ");
  panel.publish();
  assert.equal(panel.maps().length, 1);
  assert.ok(!statuses().includes(labels.publishDone));
});

it("requires a name for a reopened map and keeps immediate typing during restore", async (t) => {
  const panel = await publishPanel(t, () => ({ accepted: true, maps: [], results: [] }));
  assert.equal(panel.name.value, "Local");
  const link = reopenMap();
  assert.equal(panel.name.value, "");
  panel.type("   ");
  panel.publish();
  assert.equal(panel.name.validity.valueMissing, true);
  assert.equal(panel.maps().length, 0);
  panel.type("City parks");
  panel.plugin.applyProjectState?.(panel.app, link);
  assert.equal(panel.name.value, "City parks");
  panel.publish();
  // Drain the publish handler before checking the captured manifest.
  await nextTurn();
  assert.equal(panel.maps()[0].key, link.mapKey);
  assert.equal(panel.maps()[0].name, "City parks");
  panel.plugin.applyProjectState?.(panel.app, { ...link, mapKey: "another" });
  assert.equal(panel.name.value, "");
});

it("retries a lost first response with the attempted name and key", async (t) => {
  const panel = await publishPanel(t, () => {
    throw new TypeError("Response lost");
  });
  panel.type("City parks");
  panel.publish();
  // The failed apply must finish before retrying.
  await nextTurn();
  assert.equal(panel.name.value, "City parks");
  const [first] = panel.maps();
  assert.ok(first.key);
  assert.deepEqual(panel.plugin.getProjectState?.(), {
    serverUrl: SERVER,
    mapKey: first.key,
    layerKeys: {},
  });
  panel.publish();
  // Let the second apply settle before tearing down the panel.
  await nextTurn();
  const [, retry] = panel.maps();
  assert.equal(retry.key, first.key);
  assert.equal(retry.name, "City parks");
});

for (const outcome of ["accepted", "lost"]) {
  it(`keeps the name after reconnecting before the first ${outcome} response`, async (t) => {
    const pending = Promise.withResolvers<void>();
    let applies = 0;
    const panel = await publishPanel(t, async (body) => {
      if (++applies === 1) await pending.promise;
      const { key } = (body as GeoLensManifestRequest).maps![0];
      return { accepted: true, maps: [{ map_key: key, action: "update", map_id: "m" }] };
    });
    reopenMap(null);
    panel.type("City parks");
    panel.publish();
    try {
      await panel.connect();
      assert.equal(panel.name.disabled, true);
      assert.equal(panel.calls.filter((call) => call.path === "/api/capabilities").length, 2);
      if (outcome === "lost") pending.reject(new TypeError("Response lost"));
    } finally {
      pending.resolve();
      // Settle the original publish after the reconnect.
      await nextTurn();
    }
    assert.equal(panel.name.value, "City parks");
    panel.publish();
    // Capture the next manifest after the panel is re-enabled.
    await nextTurn();
    const [first, retry] = panel.maps();
    assert.ok(first.key);
    assert.equal(retry.key, first.key);
    assert.equal(retry.name, "City parks");
  });

  it(`keeps the first map key when the ${outcome} response precedes restore`, async (t) => {
    const panel = await publishPanel(t, (body) => {
      if (outcome === "lost") throw new TypeError("Response lost");
      const { key } = (body as { maps: { key: string }[] }).maps[0];
      return {
        accepted: true,
        maps: [{ map_key: key, action: "create", map_id: "m" }],
        results: [],
      };
    });
    reopenMap(null);
    panel.type("City parks");
    panel.publish();
    // Restore runs only after the first apply has settled.
    await nextTurn();
    const [first] = panel.maps();
    assert.ok(first.key);
    for (const style of ["terrain", "streets"]) {
      useAppStore.setState({ basemapStyleUrl: `https://styles.invalid/${style}` });
      const settings = useAppStore.getState().projectPlugins?.settings;
      panel.plugin.applyProjectState?.(panel.app, settings?.[GEOLENS_PLUGIN_ID]);
      assert.equal(panel.name.value, "City parks");
      assert.deepEqual(settings?.[GEOLENS_PLUGIN_ID], {
        serverUrl: SERVER,
        mapKey: first.key,
        layerKeys: {},
      });
    }
    panel.publish();
    // Check the retry request after the fake response.
    await nextTurn();
    assert.equal(panel.maps()[1].key, first.key);
    assert.equal(panel.maps()[1].name, "City parks");
    panel.plugin.applyProjectState?.(panel.app, undefined);
    assert.equal(panel.plugin.getProjectState?.(), undefined);
    assert.equal(panel.name.value, useAppStore.getState().projectName);
  });
}

for (const step of ["first", "map-only"]) {
  for (const status of [504, 422]) {
    it(`retries a ${step} apply after HTTP ${status} without duplicating the map`, async (t) => {
      const saved = new Map<string, string>();
      let attempts = 0;
      const panel = await publishPanel(t, (body) => {
        const { maps, datasets } = body as GeoLensManifestRequest;
        const { key, name } = maps![0];
        if (step === "map-only" && attempts === 0 && datasets.length) {
          return {
            accepted: true,
            results: [{ dataset_key: datasets[0].key, action: "create", job_id: "job" }],
            maps: [
              {
                map_key: key,
                action: "error",
                messages: [{ code: "A052", severity: "error", message: "wait" }],
              },
            ],
          };
        }
        if (++attempts === 1 && status === 422) {
          return Response.json({ detail: "Invalid map" }, { status });
        }
        saved.set(key, name);
        if (attempts === 1) return new Response("<html>Gateway Timeout</html>", { status });
        return {
          accepted: true,
          results: [],
          maps: [{ map_key: key, action: "update", map_id: "parks" }],
        };
      });
      reopenMap(null);
      useAppStore.setState({ layers: [layer()] });
      panel.type("City parks");
      panel.publish();
      // The panel finishes hashing and uploading before the apply.
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      const sent = panel.maps();
      assert.equal(sent.length, step === "first" ? 1 : 2);
      const key = sent[0].key;
      assert.equal(saved.size, status === 504 ? 1 : 0);
      assert.equal(
        panel.calls.some((call) => call.path.endsWith("/cancel")),
        step === "first" && status === 422,
      );
      assert.equal(panel.name.value, "City parks");
      panel.publish();
      // Inspect the saved map only after the retry completes.
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      const retry = panel.maps()[sent.length];
      assert.equal(retry.name, "City parks");
      if (status === 504) assert.equal(retry.key, key);
      else assert.notEqual(retry.key, key);
      assert.deepEqual([...saved], [[retry.key, "City parks"]]);
    });
  }
}

it("keeps the original keys after an empty apply fails on another server", async (t) => {
  const sent: GeoLensManifestRequest[] = [];
  const failure = () => new Response("Bad gateway", { status: 502 });
  const panel = await publishPanel(
    t,
    (body) => {
      sent.push(body as GeoLensManifestRequest);
      return failure();
    },
    () => (sent.length ? { job_id: "job" } : failure()),
  );
  const original = reopenMap("saved-map", { "layer-1": "saved-layer" });
  panel.plugin.applyProjectState?.(panel.app, original);
  useAppStore.setState({ layers: [layer()] });
  await panel.connect("https://other.invalid");
  panel.type("New map");
  panel.publish();
  // Both the upload and the empty apply must fail before reconnecting.
  await t.waitFor(() => assert.equal(panel.name.disabled, false));
  assert.equal(sent[0].maps, undefined);
  assert.deepEqual(sent[0].datasets, []);
  assert.deepEqual(panel.plugin.getProjectState?.(), original);
  const settings = useAppStore.getState().projectPlugins?.settings;
  assert.deepEqual(settings?.[GEOLENS_PLUGIN_ID], original);
  await panel.connect();
  assert.equal(panel.name.value, "");
  panel.type("City parks");
  panel.publish();
  // Inspect the original server's manifest after the upload.
  await t.waitFor(() => assert.equal(panel.name.disabled, false));
  assert.equal(sent[1].maps![0].key, original.mapKey);
  assert.equal(sent[1].datasets[0].key, original.layerKeys["layer-1"]);
});

it("a different map restored during publication keeps its own key", async (t) => {
  const pending = Promise.withResolvers<unknown>();
  const panel = await publishPanel(t, () => pending.promise);
  reopenMap(null);
  panel.type("City parks");
  panel.publish();
  const other = { serverUrl: SERVER, mapKey: "other", layerKeys: {} };
  try {
    // Apply a different setting while the server is still processing the request.
    await nextTurn();
    panel.plugin.applyProjectState?.(panel.app, other);
    assert.equal(panel.name.value, "");
  } finally {
    pending.reject(new TypeError("Response lost"));
    // Let the lost response reach the panel.
    await nextTurn();
  }
  assert.deepEqual(panel.plugin.getProjectState?.(), other);
  assert.equal(panel.name.value, "");
});

it("clears an outgoing name immediately when a project opens during publication", async (t) => {
  const pending = Promise.withResolvers<unknown>();
  const panel = await publishPanel(t, () => pending.promise);
  panel.type("Outgoing draft");
  panel.publish();
  try {
    // Wait for the manifest request to reach the fake server.
    await nextTurn();
    assert.equal(panel.name.disabled, true);
    const link = reopenMap();
    assert.equal(panel.name.value, "");
    panel.plugin.applyProjectState?.(panel.app, link);
  } finally {
    pending.resolve({ accepted: true, maps: [], results: [] });
    // Drain the outgoing request before checking the new project.
    await nextTurn();
  }
  assert.equal(panel.name.disabled, false);
  assert.equal(panel.name.value, "");
  assert.equal(panel.name.required, true);
});

describe("runGeoLensPublish", () => {
  beforeEach(() => resetGeoLensPublishCache());

  it("uploads, waits for the job and sends the map again", async () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries[0].datasetKey!;
    let applies = 0;
    let polls = 0;
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": (body) => {
        // The client sends multipart form data and leaves the boundary header
        // to the transport.
        assert.ok(body instanceof FormData);
        const file = body.get("file");
        assert.ok(file instanceof Blob);
        assert.equal((file as File).name, `${key}.geojson`);
        return { job_id: "job-1" };
      },
      "POST /api/ingest/manifest/apply": (body) => {
        applies++;
        const manifest = body as { datasets: unknown[] };
        if (applies === 1) {
          assert.equal(manifest.datasets.length, 1);
          return {
            accepted: true,
            results: [{ dataset_key: key, action: "create", job_id: "job-1", message: "" }],
            maps: [
              {
                map_key: plan.mapKey,
                action: "error",
                messages: [{ code: "A052", severity: "error", message: "wait", layer: "layer-1" }],
              },
            ],
          };
        }
        assert.equal(manifest.datasets.length, 0);
        const resent = (body as { maps: { key: string; layers: { dataset_key?: string }[] }[] })
          .maps[0];
        assert.equal(resent.key, plan.mapKey);
        assert.deepEqual(
          resent.layers.map((l) => l.dataset_key),
          [key],
        );
        return {
          accepted: true,
          results: [],
          maps: [
            {
              map_key: plan.mapKey,
              action: "create",
              map_id: "m-1",
              messages: [],
              links: { viewer: `${SERVER}/maps/m-1` },
            },
          ],
        };
      },
      "GET /api/jobs/job-1": () =>
        ++polls < 2 ? { status: "running" } : { status: "complete", dataset_id: "d-1" },
    });
    const result = await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, {
      mapName: "Map",
      visibility: "private",
      intent: "published",
      dryRun: false,
      clientVersion: "test",
      fetchImpl,
      pollMs: 1,
      layers: new Map([["layer-1", layer()]]),
    });
    assert.equal(applies, 2);
    assert.equal(result.map?.action, "create");
    assert.equal(result.map?.viewerUrl, `${SERVER}/maps/m-1`);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.state, {
      serverUrl: SERVER,
      mapKey: plan.mapKey,
      layerKeys: { "layer-1": key },
    });
    const first = calls.find((c) => c.path === "/api/ingest/manifest/apply")!.body as {
      datasets: { sources: { uri: string; checksum: string }[] }[];
    };
    assert.equal(first.datasets[0].sources[0].uri, "upload:job-1");
    assert.match(first.datasets[0].sources[0].checksum, /^sha256:[0-9a-f]{64}$/);
  });

  it("cancels the upload of an unchanged dataset", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { "layer-1": "geolibre-x" },
    };
    const plan = planGeoLensPublish(input({ state }));
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-new" }),
      "POST /api/ingest/manifest/apply": () => ({
        accepted: true,
        results: [
          {
            dataset_key: "geolibre-x",
            action: "skip",
            job_id: "job-old",
            dataset_id: "d",
            message: "",
          },
        ],
        maps: [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
      }),
      "POST /api/jobs/job-new/cancel": () => ({}),
    });
    const result = await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, {
      mapName: "Map",
      visibility: "private",
      intent: "published",
      dryRun: false,
      clientVersion: "test",
      fetchImpl,
      layers: new Map([["layer-1", layer()]]),
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(calls.some((c) => c.method === "POST" && c.path === "/api/jobs/job-new/cancel"));
    assert.equal(result.state.layerKeys["layer-1"], "geolibre-x");
  });

  it("dry-runs against a staged upload, then cancels it and keeps the saved state", async () => {
    // A bare relative uri is a local staging path, which GeoLens allows only
    // admins, so the dry run validates an `upload:` source like a real publish.
    const plan = planGeoLensPublish(input());
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-dry" }),
      "POST /api/jobs/job-dry/cancel": () => ({}),
      "POST /api/ingest/manifest/apply": (body) => {
        const manifest = body as {
          dry_run: boolean;
          datasets: { sources: { uri: string; checksum?: string }[] }[];
        };
        assert.equal(manifest.dry_run, true);
        assert.equal(manifest.datasets[0].sources[0].uri, "upload:job-dry");
        assert.match(manifest.datasets[0].sources[0].checksum ?? "", /^sha256:[0-9a-f]{64}$/);
        return { accepted: true, dry_run: true, results: [], maps: [] };
      },
    });
    const result = await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, {
      mapName: "Map",
      visibility: "private",
      intent: "published",
      dryRun: true,
      clientVersion: "test",
      fetchImpl,
      layers: new Map([["layer-1", layer()]]),
    });
    const applyAt = calls.findIndex((c) => c.path === "/api/ingest/manifest/apply");
    const uploadAt = calls.findIndex((c) => c.path === "/api/ingest/upload");
    const cancelAt = calls.findIndex((c) => c.path === "/api/jobs/job-dry/cancel");
    assert.ok(uploadAt >= 0 && uploadAt < applyAt, "uploads before the dry run");
    assert.ok(cancelAt > applyAt, "cancels the staged upload after the dry run");
    assert.deepEqual(result.state, { serverUrl: SERVER, mapKey: null, layerKeys: {} });
  });

  it("leaves a layer whose ingest fails out of the map and keeps earlier keys", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { a: "geolibre-a" },
    };
    const plan = planGeoLensPublish(
      input({ state, layers: [layer({ id: "a" }), layer({ id: "b", name: "Broken" })] }),
    );
    const keyB = plan.entries.find((e) => e.layerId === "b")!.datasetKey!;
    let applies = 0;
    let secondLayers: unknown[] = [];
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: `job-${applies}-${Math.random()}` }),
      "POST /api/ingest/manifest/apply": (body) => {
        applies++;
        if (applies === 2) {
          secondLayers = (body as { maps: { layers: unknown[] }[] }).maps[0].layers;
          return {
            accepted: true,
            results: [],
            maps: [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
          };
        }
        return {
          accepted: true,
          results: [
            { dataset_key: "geolibre-a", action: "update", job_id: "ja", message: "" },
            { dataset_key: keyB, action: "create", job_id: "jb", message: "" },
          ],
          maps: [
            {
              map_key: "geolibre-map-x",
              action: "error",
              messages: [{ code: "A052", severity: "error", message: "wait" }],
            },
          ],
        };
      },
      "GET /api/jobs/ja": () => ({ status: "failed", error_message: "bad geometry" }),
      "GET /api/jobs/jb": () => ({ status: "failed", error_message: "bad geometry" }),
    });
    const result = await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, {
      mapName: "Map",
      visibility: "private",
      intent: "published",
      dryRun: false,
      clientVersion: "test",
      fetchImpl,
      pollMs: 1,
      layers: new Map([
        ["a", layer({ id: "a" })],
        ["b", layer({ id: "b" })],
      ]),
    });
    // "a" still exists on the server (its replacement failed), so the map is
    // sent with it; "b" never got a dataset and is left out.
    assert.equal(applies, 2);
    assert.deepEqual(
      (secondLayers as { dataset_key?: string }[]).map((l) => l.dataset_key),
      ["geolibre-a"],
    );
    assert.equal(result.failed.length, 2);
    // "a" existed before, so its key survives; "b" never got a dataset.
    assert.deepEqual(result.state.layerKeys, { a: "geolibre-a" });
    assert.equal(result.state.mapKey, "geolibre-map-x");
  });
});

describe("GeoLens publish API parsing", () => {
  it("reads the capabilities document", async () => {
    const fetchImpl: GeoLensFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        publish_contract: 2,
        upload: { max_file_size_bytes: 1000 },
        basemaps: [{ id: "openfreemap-dark", name: "Dark" }, { name: "no id" }],
        flags: { require_metadata_for_publish: false },
        status_order: ["draft", "published"],
        me: { permissions: ["upload"] },
      }),
    });
    const caps = await fetchPublishCapabilities({ baseUrl: SERVER }, fetchImpl);
    assert.equal(caps.publishContract, 2);
    assert.equal(caps.maxFileSizeBytes, 1000);
    assert.deepEqual(caps.basemaps, [{ id: "openfreemap-dark", name: "Dark" }]);
    assert.equal(caps.canUpload, true);
  });

  it("normalizes an apply answer without trusting its shape", () => {
    const parsed = parseManifestResponse({
      accepted: true,
      results: [
        { dataset_key: "k", action: "weird", job_id: 5, links: { page: "https://x.org/p" } },
        { nope: true },
      ],
      maps: [
        {
          map_key: "m",
          action: "update",
          messages: [{ code: "A1", message: "hi", severity: "bogus" }],
        },
      ],
    });
    assert.equal(parsed.datasets.length, 1);
    assert.equal(parsed.datasets[0].action, "error");
    assert.equal(parsed.datasets[0].jobId, null);
    assert.equal(parsed.datasets[0].pageUrl, "https://x.org/p");
    assert.equal(parsed.maps[0].messages[0].severity, "info");
  });
});

describe("review fixes", () => {
  beforeEach(() => resetGeoLensPublishCache());

  const runOptions = (fetchImpl: GeoLensFetch, layers: GeoLibreLayer[], extra = {}) => ({
    mapName: "Map",
    visibility: "private" as const,
    intent: "published",
    dryRun: false,
    clientVersion: "test",
    fetchImpl,
    pollMs: 1,
    layers: new Map(layers.map((l) => [l.id, l])),
    ...extra,
  });

  it("keeps the values of an excluded field out of styles and filters", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            fieldVisibility: { kind: "excluded" },
            filterExpression: ["==", ["get", "kind"], "x"],
            style: style({
              vectorStyleMode: "categorized",
              vectorStyleProperty: "kind",
              vectorStyleStops: [{ value: "x", color: "#ff0000" }],
              labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "kind" },
            }),
          }),
        ],
      }),
    );
    const entry = plan.entries[0];
    const sent = JSON.stringify(entry.mapLayer);
    assert.ok(!sent.includes('"kind"'), sent);
    assert.equal(entry.mapLayer!.paint!["circle-color"], DEFAULT_LAYER_STYLE.fillColor);
    assert.equal(entry.mapLayer!.filter, undefined);
    assert.equal(entry.mapLayer!.label_config, undefined);
    assert.ok(entry.losses.some((l) => l.kind === "excluded_field"));
  });

  it("matches only exact basemap counterparts and reports a hidden basemap", () => {
    const basemaps = [{ id: "openfreemap-dark" }, { id: "openfreemap-positron" }];
    const carto = matchBasemap(
      "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json",
      true,
      basemaps,
    );
    assert.equal(carto.id, null);
    assert.equal(carto.loss?.kind, "basemap");
    const hidden = matchBasemap("https://tiles.openfreemap.org/styles/dark", false, basemaps);
    assert.equal(hidden.id, null);
    assert.equal(hidden.loss?.kind, "basemap");
  });

  it("draws mixed-geometry heatmaps as circles and reports it", () => {
    const mixed: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        ...points.features,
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
    };
    const plan = planGeoLensPublish(
      input({ layers: [layer({ geojson: mixed, style: style({ pointRenderer: "heatmap" }) })] }),
    );
    const entry = plan.entries[0];
    assert.ok("circle-color" in entry.mapLayer!.paint!);
    assert.notEqual(entry.mapLayer!.style_config?.render_mode, "heatmap");
    assert.ok(entry.losses.some((l) => l.detail.includes("point-only")));
  });

  it("reports a layer with no supported geometry as not publishable", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  properties: {},
                  geometry: { type: "GeometryCollection", geometries: [] },
                },
              ],
            },
          }),
        ],
      }),
    );
    assert.equal(plan.entries[0].status, "unsupported");
  });

  it("reports a meters outline width published as pixels", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            geojson: polygons,
            style: style({ strokeWidthUnit: "meters", strokeWidth: 50 }),
          }),
        ],
      }),
    );
    assert.ok(plan.entries[0].losses.some((l) => l.detail.includes("meters")));
  });

  it("flags a view-limited GeoLens GeoJSON layer and unsaved edits", () => {
    const plan = planGeoLensPublish(
      input({
        hasPendingEdits: () => true,
        layers: [
          layer({
            metadata: {
              sourceKind: "geolens-features",
              geolensBaseUrl: SERVER,
              geolensDatasetId: "d-1",
              geolensBbox: [0, 0, 1, 1],
            },
          }),
        ],
      }),
    );
    const kinds = plan.entries[0].losses.filter((l) => l.kind === "server_dataset");
    assert.equal(kinds.length, 2);
  });

  it("retains the map and dataset keys when the map-only response is lost", async () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries[0].datasetKey!;
    let applies = 0;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-1" }),
      "POST /api/ingest/manifest/apply": () => {
        if (++applies === 2) throw new Error("network down");
        return {
          accepted: true,
          results: [{ dataset_key: key, action: "create", job_id: "job-1", message: "" }],
          maps: [
            {
              map_key: plan.mapKey,
              action: "error",
              messages: [{ code: "A052", severity: "error", message: "wait" }],
            },
          ],
        };
      },
      "GET /api/jobs/job-1": () => ({ status: "complete", dataset_id: "d" }),
    });
    const result = await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [layer()]),
    );
    assert.equal(result.error, "network down");
    assert.equal(result.map, null);
    assert.equal(result.state.mapKey, plan.mapKey);
    assert.deepEqual(result.state.layerKeys, { "layer-1": key });
  });

  it("keeps the key of a job still running at the deadline and skips the map", async () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries[0].datasetKey!;
    let applies = 0;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-1" }),
      "POST /api/ingest/manifest/apply": () => {
        applies++;
        return {
          accepted: true,
          results: [{ dataset_key: key, action: "create", job_id: "job-1", message: "" }],
          maps: [
            {
              map_key: plan.mapKey,
              action: "error",
              messages: [{ code: "A052", severity: "error", message: "wait" }],
            },
          ],
        };
      },
      "GET /api/jobs/job-1": () => ({ status: "running" }),
    });
    const result = await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [layer()], { timeoutMs: 20 }),
    );
    assert.equal(applies, 1);
    assert.equal(result.state.mapKey, null);
    assert.deepEqual(
      result.pending.map((p) => p.layerId),
      ["layer-1"],
    );
    assert.deepEqual(result.failed, []);
    assert.equal(result.state.layerKeys["layer-1"], key);
  });

  it("does not upload a layer again when it is unchanged since the last publish", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { "layer-1": "geolibre-x" },
    };
    const plan = planGeoLensPublish(input({ state }));
    let uploads = 0;
    let lastManifest: {
      datasets: unknown[];
      maps?: { layers: { dataset_key?: string }[] }[];
    } | null = null;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: `job-${++uploads}` }),
      "POST /api/ingest/manifest/apply": (body) => {
        lastManifest = body as typeof lastManifest;
        return {
          accepted: true,
          results: lastManifest!.datasets.length
            ? [{ dataset_key: "geolibre-x", action: "skip", job_id: "job-old", message: "" }]
            : [],
          maps: [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
        };
      },
      "POST /api/jobs/job-1/cancel": () => ({}),
    });
    await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [layer()]),
    );
    assert.equal(uploads, 1);
    const second = await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [layer()]),
    );
    assert.equal(uploads, 1);
    assert.equal(lastManifest!.datasets.length, 0);
    assert.equal(lastManifest!.maps![0].layers[0].dataset_key, "geolibre-x");
    assert.equal(second.datasets[0].action, "skip");
  });

  for (const reply of ["lost", "504"]) {
    it(`sends a dataset again as private after a public publish ended unknown (${reply})`, async () => {
      const state: GeoLensProjectState = {
        serverUrl: SERVER,
        mapKey: "geolibre-map-x",
        layerKeys: { "layer-1": "geolibre-x" },
      };
      const plan = planGeoLensPublish(input({ state }));
      // What the server holds: it commits the public publish, then its reply fails.
      let visibility: string | undefined;
      let applies = 0;
      const { fetchImpl } = fakeServer({
        "POST /api/ingest/upload": () => ({ job_id: "job-1" }),
        "POST /api/ingest/manifest/apply": (body) => {
          const { datasets } = body as GeoLensManifestRequest;
          if (datasets.length) visibility = datasets[0].visibility;
          if (++applies === 2) {
            if (reply === "lost") throw new TypeError("Failed to fetch");
            return new Response("Gateway Timeout", { status: 504 });
          }
          return {
            accepted: true,
            results: datasets.map(({ key }) => ({ dataset_key: key, action: "skip" })),
            maps: [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
          };
        },
        "POST /api/jobs/job-1/cancel": () => ({}),
      });
      const publish = (chosen: "private" | "public") =>
        runGeoLensPublish(
          { baseUrl: SERVER, apiKey: "k" },
          plan,
          runOptions(fetchImpl, [layer()], { visibility: chosen }),
        );
      await publish("private");
      await assert.rejects(publish("public"), GeoLensPublishUnknownOutcomeError);
      assert.equal(visibility, "public");
      await publish("private");
      assert.equal(visibility, "private");
    });
  }

  it("dry-runs an unchanged layer by reference without uploading it again", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { "layer-1": "geolibre-x" },
    };
    const plan = planGeoLensPublish(input({ state }));
    let uploads = 0;
    let lastManifest: {
      dry_run: boolean;
      datasets: unknown[];
      maps?: { layers: { dataset_key?: string }[] }[];
    } | null = null;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: `job-${++uploads}` }),
      "POST /api/ingest/manifest/apply": (body) => {
        lastManifest = body as typeof lastManifest;
        return {
          accepted: true,
          results: lastManifest!.datasets.length
            ? [{ dataset_key: "geolibre-x", action: "skip", job_id: "job-old", message: "" }]
            : [],
          maps: [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
        };
      },
      "POST /api/jobs/job-1/cancel": () => ({}),
    });
    await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [layer()]),
    );
    assert.equal(uploads, 1);
    const dry = await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, {
      ...runOptions(fetchImpl, [layer()]),
      dryRun: true,
    });
    assert.equal(uploads, 1);
    assert.equal(lastManifest!.dry_run, true);
    assert.equal(lastManifest!.datasets.length, 0);
    assert.equal(lastManifest!.maps![0].layers[0].dataset_key, "geolibre-x");
    assert.equal(dry.datasets[0].action, "skip");
  });

  it("keeps the key of a layer that has no features loaded this time", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { a: "geolibre-a", empty: "geolibre-e" },
    };
    const emptyLayer = layer({ id: "empty", geojson: undefined });
    const plan = planGeoLensPublish(input({ state, layers: [layer({ id: "a" }), emptyLayer] }));
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-1" }),
      "POST /api/ingest/manifest/apply": () => ({
        accepted: true,
        results: [{ dataset_key: "geolibre-a", action: "skip", job_id: "j", message: "" }],
        maps: [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
      }),
      "POST /api/jobs/job-1/cancel": () => ({}),
    });
    const result = await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [layer({ id: "a" }), emptyLayer]),
    );
    assert.deepEqual(result.state.layerKeys, { a: "geolibre-a", empty: "geolibre-e" });
  });

  it("accepts only typed capability values and http(s) links", async () => {
    const fetchImpl: GeoLensFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ publish_contract: [2], upload: { max_file_size_bytes: true } }),
    });
    const caps = await fetchPublishCapabilities({ baseUrl: SERVER }, fetchImpl);
    assert.equal(caps.publishContract, 0);
    assert.equal(caps.maxFileSizeBytes, null);
    const parsed = parseManifestResponse({
      maps: [{ map_key: "m", action: "create", links: { viewer: "javascript:alert(1)" } }],
      results: [{ dataset_key: "k", action: "create", links: { page: "https://x.org/d/1" } }],
    });
    assert.equal(parsed.maps[0].viewerUrl, null);
    assert.equal(parsed.datasets[0].pageUrl, "https://x.org/d/1");
  });
});

describe("review fixes, round 2", () => {
  beforeEach(() => resetGeoLensPublishCache());

  const runOptions = (fetchImpl: GeoLensFetch, layers: GeoLibreLayer[], extra = {}) => ({
    mapName: "Map",
    visibility: "private" as const,
    intent: "published",
    dryRun: false,
    clientVersion: "test",
    fetchImpl,
    pollMs: 1,
    layers: new Map(layers.map((l) => [l.id, l])),
    ...extra,
  });

  it("strips editor-internal properties and virtual fields built on excluded ones", () => {
    const collection: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "A", salary: 10, band: "low", __gm_shape: "circle" },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    };
    const out = geoJsonForUpload(
      layer({
        geojson: collection,
        fieldVisibility: { salary: "excluded" },
        virtualFields: [
          { id: "v", name: "band", expression: "CASE WHEN \"salary\" < 20 THEN 'low' END" },
        ],
      }),
    );
    assert.deepEqual(out.features[0].properties, { name: "A" });
  });

  it("hashes the same without Web Crypto", async () => {
    const bytes = new TextEncoder().encode("GeoLibre publish".repeat(20));
    assert.equal(sha256HexPortable(bytes), await sha256Hex(bytes));
    assert.equal(
      sha256HexPortable(new Uint8Array()),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("refuses COG URLs that carry credentials", () => {
    const cog = (url: string) =>
      layer({
        id: url,
        type: "cog",
        geojson: undefined,
        source: { url },
        metadata: { rasterSource: "url" },
      });
    const plan = planGeoLensPublish(
      input({
        layers: [
          cog("https://user:pw@x.org/a.tif"),
          cog("https://x.org/b.tif?X-Amz-Signature=abc"),
          cog("https://x.org/c.tif?v=2"),
        ],
      }),
    );
    const status = Object.fromEntries(plan.entries.map((e) => [e.layerId, e.status]));
    assert.equal(status["https://user:pw@x.org/a.tif"], "unsupported");
    assert.equal(status["https://x.org/b.tif?X-Amz-Signature=abc"], "unsupported");
    assert.equal(status["https://x.org/c.tif?v=2"], "publishable");
  });

  it("matches OpenFreeMap by host and path, not by a mention in the query", () => {
    const basemaps = [{ id: "openfreemap-positron" }];
    assert.equal(
      matchBasemap(
        "https://example.org/style.json?src=https://tiles.openfreemap.org/styles/positron",
        true,
        basemaps,
      ).id,
      null,
    );
    assert.equal(
      matchBasemap("https://tiles.openfreemap.org/styles/positron", true, basemaps).id,
      "openfreemap-positron",
    );
  });

  it("rejects numeric strings that overflow to infinity", async () => {
    const fetchImpl: GeoLensFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        publish_contract: "9".repeat(400),
        upload: { max_file_size_bytes: "1048576" },
      }),
    });
    const caps = await fetchPublishCapabilities({ baseUrl: SERVER }, fetchImpl);
    assert.equal(caps.publishContract, 0);
    assert.equal(caps.maxFileSizeBytes, 1048576);
  });

  it("draws a heatmap tile layer from this server as circles", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            type: "vector-tiles",
            geojson: undefined,
            style: style({ pointRenderer: "heatmap" }),
            metadata: { geolensBaseUrl: SERVER, geolensDatasetId: "d", geometryType: "point" },
          }),
        ],
      }),
    );
    const mapLayer = plan.entries[0].mapLayer!;
    assert.ok("circle-color" in mapLayer.paint!);
    assert.notEqual(mapLayer.style_config?.render_mode, "heatmap");
  });

  it("reports excluded fields left in a same-server dataset", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            type: "vector-tiles",
            geojson: undefined,
            fieldVisibility: { secret: "excluded" },
            metadata: { geolensBaseUrl: SERVER, geolensDatasetId: "d", geometryType: "point" },
          }),
        ],
      }),
    );
    assert.ok(plan.entries[0].losses.some((l) => l.kind === "excluded_field"));
  });

  it("does not fall back to an older copy when a redacted upload fails", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { "layer-1": "geolibre-x" },
    };
    const redactedLayer = layer({ fieldVisibility: { secret: "excluded" } });
    const plan = planGeoLensPublish(input({ state, layers: [redactedLayer] }));
    let applies = 0;
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/manifest/apply": () => {
        applies++;
        return { accepted: true, results: [], maps: [] };
      },
    });
    // The upload endpoint is missing, so the upload fails.
    const result = await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [redactedLayer]),
    );
    assert.equal(result.failed.length, 1);
    // Nothing is left to send as a map, and the old dataset isn't referenced.
    assert.equal(applies, 1);
    const sent = calls.find((c) => c.path === "/api/ingest/manifest/apply")!.body;
    assert.ok(!JSON.stringify(sent).includes("geolibre-x"), JSON.stringify(sent));
  });

  it("keeps the planned keys when the first apply gets no answer", async () => {
    const plan = planGeoLensPublish(input());
    const fetchImpl: GeoLensFetch = async (url) => {
      if (url.endsWith("/api/ingest/upload"))
        return { ok: true, status: 201, json: async () => ({ job_id: "j" }) };
      throw new TypeError("Failed to fetch");
    };
    await assert.rejects(
      runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, runOptions(fetchImpl, [layer()])),
      (error: unknown) =>
        error instanceof GeoLensPublishUnknownOutcomeError &&
        error.state.mapKey === plan.mapKey &&
        error.state.layerKeys["layer-1"] === plan.entries[0].datasetKey,
    );
  });

  it("uploads again after a replacement was still running", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { "layer-1": "geolibre-x" },
    };
    const plan = planGeoLensPublish(input({ state }));
    let uploads = 0;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: `job-${++uploads}` }),
      "POST /api/ingest/manifest/apply": () => ({
        accepted: true,
        results: [
          { dataset_key: "geolibre-x", action: "update", job_id: `job-${uploads}`, message: "" },
        ],
        maps: [
          {
            map_key: "geolibre-map-x",
            action: "error",
            messages: [{ code: "A052", severity: "error", message: "wait" }],
          },
        ],
      }),
      "GET /api/jobs/*": () => ({ status: "running" }),
    });
    await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [layer()], { timeoutMs: 10 }),
    );
    await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      runOptions(fetchImpl, [layer()], { timeoutMs: 10 }),
    );
    assert.equal(uploads, 2);
  });
});

describe("review fixes, round 3", () => {
  beforeEach(() => resetGeoLensPublishCache());

  it("publishes no guessed paint for a same-server layer of unknown geometry", () => {
    const plan = planGeoLensPublish(
      input({
        layers: [
          layer({
            type: "vector-tiles",
            geojson: undefined,
            metadata: { geolensBaseUrl: SERVER, geolensDatasetId: "d" },
          }),
        ],
      }),
    );
    const entry = plan.entries[0];
    assert.equal(entry.mapLayer!.paint, undefined);
    assert.ok(entry.losses.some((l) => l.detail.includes("geometry type is unknown")));
  });

  it("uploads a reused dataset again in the same run when the server lost it", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { "layer-1": "geolibre-x" },
    };
    const plan = planGeoLensPublish(input({ state }));
    let uploads = 0;
    let deleted = false;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: `job-${++uploads}` }),
      "POST /api/ingest/manifest/apply": (body) => {
        const manifest = body as { datasets: unknown[] };
        if (manifest.datasets.length) {
          return {
            accepted: true,
            results: [
              {
                dataset_key: "geolibre-x",
                action: deleted ? "create" : "skip",
                job_id: deleted ? `job-${uploads}` : "old",
                message: "",
              },
            ],
            maps: deleted
              ? [
                  {
                    map_key: "geolibre-map-x",
                    action: "error",
                    messages: [
                      { code: "A052", severity: "error", message: "wait", layer: "layer-1" },
                    ],
                  },
                ]
              : [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
          };
        }
        // A map naming only the (deleted) dataset by key.
        return deleted
          ? {
              accepted: true,
              results: [],
              maps: [
                {
                  map_key: "geolibre-map-x",
                  action: "error",
                  messages: [
                    { code: "A052", severity: "error", message: "gone", layer: "layer-1" },
                  ],
                },
              ],
            }
          : {
              accepted: true,
              results: [],
              maps: [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
            };
      },
      "GET /api/jobs/*": () => ({ status: "complete", dataset_id: "d2" }),
      "POST /api/jobs/*": () => ({}),
    });
    const options = {
      mapName: "Map",
      visibility: "private" as const,
      intent: "published",
      dryRun: false,
      clientVersion: "test",
      fetchImpl,
      pollMs: 1,
      layers: new Map([["layer-1", layer()]]),
    };
    await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, options);
    assert.equal(uploads, 1);
    deleted = true;
    await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, options);
    // The reused publish found the dataset gone and uploaded it again at once.
    assert.equal(uploads, 2);
  });
});

describe("review fixes, round 4", () => {
  beforeEach(() => resetGeoLensPublishCache());

  const opts = (fetchImpl: GeoLensFetch, extra = {}) => ({
    mapName: "Map",
    visibility: "private" as const,
    intent: "published",
    dryRun: false,
    clientVersion: "test",
    fetchImpl,
    pollMs: 1,
    layers: new Map([["layer-1", layer()]]),
    ...extra,
  });

  it("keeps the planned keys when the user cancels during the first apply", async () => {
    const plan = planGeoLensPublish(input());
    const controller = new AbortController();
    const fetchImpl: GeoLensFetch = async (url) => {
      if (url.endsWith("/api/ingest/upload"))
        return { ok: true, status: 201, json: async () => ({ job_id: "j" }) };
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    };
    await assert.rejects(
      runGeoLensPublish(
        { baseUrl: SERVER, apiKey: "k" },
        plan,
        opts(fetchImpl, { signal: controller.signal }),
      ),
      (error: unknown) =>
        error instanceof GeoLensPublishUnknownOutcomeError &&
        error.cancelled &&
        error.state.layerKeys["layer-1"] === plan.entries[0].datasetKey,
    );
  });

  it("uploads a reused dataset again when the map names it in an error of any code", async () => {
    const state: GeoLensProjectState = {
      serverUrl: SERVER,
      mapKey: "geolibre-map-x",
      layerKeys: { "layer-1": "geolibre-x" },
    };
    const plan = planGeoLensPublish(input({ state }));
    let uploads = 0;
    let broken = false;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: `job-${++uploads}` }),
      "POST /api/ingest/manifest/apply": (body) => {
        const manifest = body as { datasets: unknown[] };
        const results = manifest.datasets.length
          ? [{ dataset_key: "geolibre-x", action: "skip", job_id: "old", message: "" }]
          : [];
        const map =
          broken && !manifest.datasets.length
            ? {
                map_key: "geolibre-map-x",
                action: "error",
                messages: [{ code: "A099", severity: "error", message: "gone", layer: "layer-1" }],
              }
            : { map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] };
        return { accepted: true, results, maps: [map] };
      },
      "POST /api/jobs/*": () => ({}),
    });
    await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, opts(fetchImpl));
    broken = true;
    await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, opts(fetchImpl));
    assert.equal(uploads, 2);
  });

  it("treats a fanned-out job as finished", async () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries[0].datasetKey!;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-1" }),
      "POST /api/ingest/manifest/apply": () => ({
        accepted: true,
        results: [{ dataset_key: key, action: "create", job_id: "job-1", message: "" }],
        maps: [
          {
            map_key: plan.mapKey,
            action: "error",
            messages: [{ code: "A052", severity: "error", message: "wait" }],
          },
        ],
      }),
      "GET /api/jobs/job-1": () => ({ status: "fanned_out" }),
    });
    const result = await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      opts(fetchImpl, { timeoutMs: 60_000 }),
    );
    assert.deepEqual(result.pending, []);
    assert.equal(result.failed.length, 1);
  });
});

describe("review fixes, round 5", () => {
  beforeEach(() => resetGeoLensPublishCache());

  const opts = (fetchImpl: GeoLensFetch, layers: GeoLibreLayer[], extra = {}) => ({
    mapName: "Map",
    visibility: "private" as const,
    intent: "published",
    dryRun: false,
    clientVersion: "test",
    fetchImpl,
    pollMs: 1,
    layers: new Map(layers.map((l) => [l.id, l])),
    ...extra,
  });

  it("keeps polling the other jobs when one status request fails", async () => {
    const plan = planGeoLensPublish(input({ layers: [layer({ id: "a" }), layer({ id: "b" })] }));
    const keyA = plan.entries.find((e) => e.layerId === "a")!.datasetKey!;
    const keyB = plan.entries.find((e) => e.layerId === "b")!.datasetKey!;
    let applies = 0;
    let uploads = 0;
    const jobToKey = new Map<string, string>();
    const fetchImpl: GeoLensFetch = async (url, init) => {
      const path = new URL(url).pathname;
      const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
      if (path === "/api/ingest/upload") return ok({ job_id: `job-${++uploads}` });
      if (path === "/api/ingest/manifest/apply") {
        applies++;
        const body = JSON.parse(init!.body as string) as {
          datasets: { key: string; sources: { uri: string }[] }[];
        };
        if (applies === 1) {
          for (const d of body.datasets) jobToKey.set(d.sources[0].uri.slice(7), d.key);
          return ok({
            accepted: true,
            results: body.datasets.map((d) => ({
              dataset_key: d.key,
              action: "create",
              job_id: d.sources[0].uri.slice(7),
              message: "",
            })),
            maps: [
              {
                map_key: plan.mapKey,
                action: "error",
                messages: [{ code: "A052", severity: "error", message: "wait" }],
              },
            ],
          });
        }
        return ok({
          accepted: true,
          results: [],
          maps: [{ map_key: plan.mapKey, action: "create", map_id: "m", messages: [] }],
        });
      }
      // One job's status endpoint is down; the other completes.
      const jobKey = jobToKey.get(path.split("/").pop()!);
      if (jobKey === keyA) return { ok: false, status: 503, json: async () => ({}) };
      return ok({ status: "complete", dataset_id: "d" });
    };
    const result = await runGeoLensPublish(
      { baseUrl: SERVER, apiKey: "k" },
      plan,
      opts(fetchImpl, [layer({ id: "a" }), layer({ id: "b" })]),
    );
    assert.equal(result.error, null);
    assert.deepEqual(
      result.pending.map((p) => p.layerId),
      ["a"],
    );
    assert.equal(result.state.layerKeys.b, keyB);
    assert.equal(result.state.layerKeys.a, keyA);
  });

  it("cancels uploads that no result claims", async () => {
    const plan = planGeoLensPublish(input());
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-1" }),
      "POST /api/ingest/manifest/apply": () => ({ accepted: false, results: [], maps: [] }),
      "POST /api/jobs/job-1/cancel": () => ({}),
    });
    await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, opts(fetchImpl, [layer()]));
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(calls.some((c) => c.path === "/api/jobs/job-1/cancel"));
  });
});

describe("review fixes, round 6", () => {
  beforeEach(() => resetGeoLensPublishCache());

  it("counts only consecutive failed polls", async () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries[0].datasetKey!;
    let polls = 0;
    let applies = 0;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-1" }),
      "POST /api/ingest/manifest/apply": () =>
        ++applies === 1
          ? {
              accepted: true,
              results: [{ dataset_key: key, action: "create", job_id: "job-1", message: "" }],
              maps: [
                {
                  map_key: plan.mapKey,
                  action: "error",
                  messages: [{ code: "A052", severity: "error", message: "wait" }],
                },
              ],
            }
          : {
              accepted: true,
              results: [],
              maps: [{ map_key: plan.mapKey, action: "create", map_id: "m", messages: [] }],
            },
      // Alternate failures and "running" answers well past five failures, then complete.
      "GET /api/jobs/job-1": () => {
        polls++;
        if (polls > 16) return { status: "complete", dataset_id: "d" };
        if (polls % 2) throw new Error("blip");
        return { status: "running" };
      },
    });
    const result = await runGeoLensPublish({ baseUrl: SERVER, apiKey: "k" }, plan, {
      mapName: "Map",
      visibility: "private",
      intent: "published",
      dryRun: false,
      clientVersion: "test",
      fetchImpl,
      pollMs: 1,
      layers: new Map([["layer-1", layer()]]),
    });
    assert.deepEqual(result.pending, []);
    assert.equal(result.map?.action, "create");
  });
});

describe("review fixes, round 8", () => {
  it("fails fast on a job status the client doesn't know", async () => {
    const { fetchJobStatus } = await import("../packages/plugins/src/plugins/geolens-api");
    const answer =
      (body: unknown): GeoLensFetch =>
      async () => ({ ok: true, status: 200, json: async () => body });
    const unknown = await fetchJobStatus({ baseUrl: SERVER }, "j", answer({ status: "canceled" }));
    assert.equal(unknown.status, "failed");
    assert.match(unknown.errorMessage ?? "", /canceled/);
    const missing = await fetchJobStatus({ baseUrl: SERVER }, "j", answer({}));
    assert.equal(missing.status, "running");
  });
});
