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
import {
  setGeoLensProjectState,
  type GeoLensProjectState,
} from "../packages/plugins/src/plugins/geolens-project-state";
import {
  buildGeoLensManifest,
  geoJsonForUpload,
  GeoLensPublishUnknownOutcomeError,
  mapLayerKey,
  matchBasemap,
  planGeoLensPublish,
  publicationIntent,
  publishWarningId,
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
const checkAnswer = async () => ({ accepted: true, dry_run: true });

/** Whether a request is the dry run that a publish sends before it applies. */
function isCheck(init: Parameters<GeoLensFetch>[1]): boolean {
  return typeof init?.body === "string" && JSON.parse(init.body).dry_run === true;
}

function fakeServer(handlers: Record<string, (body: unknown, url: string) => unknown>): {
  fetchImpl: GeoLensFetch;
  calls: { method: string; path: string; body: unknown }[];
} {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchImpl: GeoLensFetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    // A manifest sent as a dry run is recorded, and handled, as "DRY".
    const method = body?.dry_run === true ? "DRY" : (init?.method ?? "GET");
    calls.push({ method, path, body });
    const handler =
      handlers[`${method} ${path}`] ??
      Object.entries(handlers).find(([k]) => {
        const [m, pattern] = k.split(" ");
        return m === method && pattern.endsWith("*") && path.startsWith(pattern.slice(0, -1));
      })?.[1];
    if (!handler && method === "DRY") {
      return { ok: true, status: 200, json: checkAnswer };
    }
    if (!handler) return { ok: false, status: 404, json: async () => ({}) };
    const out = handler(body, url);
    if (out instanceof Response) return out;
    return { ok: true, status: 200, json: async () => out } as GeoLensHttpResponse;
  };
  return { fetchImpl, calls };
}

const serverGroups = [
  { id: "g-parks", name: "Parks" },
  { id: "g-roads", name: "Roads" },
];

async function publishPanel(
  t: TestContext,
  apply: (body: unknown) => unknown,
  upload: () => unknown = () => ({ job_id: "job" }),
  dry: (body: unknown) => unknown = () => ({ accepted: true, dry_run: true }),
  earlierJob: () => unknown = () => ({ status: "complete", dataset_id: "cities" }),
  groups: () => unknown[] = () => serverGroups,
) {
  const { fetchImpl, calls } = fakeServer({
    "GET /api/search/datasets/": () => ({ features: [] }),
    "GET /api/settings/feature-flags/": () => ({}),
    "GET /api/capabilities": () => ({
      publish_contract: 2,
      me: { permissions: ["upload"], groups: groups() },
    }),
    "POST /api/ingest/upload": upload,
    "GET /api/jobs/job": () => ({ status: "complete", dataset_id: "cities" }),
    "GET /api/jobs/earlier": earlierJob,
    "POST /api/ingest/manifest/apply": apply,
    "DRY /api/ingest/manifest/apply": dry,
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
    // The plugin keeps the keys of a project that was never saved, so clear them here.
    setGeoLensProjectState(previousState);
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
      .filter((call) => call.method === "POST" && call.path === "/api/ingest/manifest/apply")
      .map((call) => (call.body as GeoLensManifestRequest).maps![0]);
  return { plugin, app, name, type, publish, maps, calls, connect, click };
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

it("calls the check without changes Analyze, as GeoLens does", async (t) => {
  const panel = await publishPanel(t, () => ({}));
  panel.click("Analyze");
  await t.waitFor(() => assert.equal(panel.name.disabled, false));
  assert.match(document.body.textContent!, /Analysis complete\. Nothing was published/);
  assert.doesNotMatch(document.body.innerHTML, /dry.run/i);
});

it("offers one publish button at a time", async (t) => {
  const panel = await publishPanel(t, () => ({}));
  const publishButtons = () =>
    [...document.querySelectorAll("button")]
      .filter((button) => !button.closest("[style*='display: none']"))
      .map((button) => button.textContent!)
      .filter((text) => text.startsWith(labels.publishRun));
  assert.deepEqual(publishButtons(), [labels.publishRun]);
  panel.click(labels.publishClose);
  assert.deepEqual(publishButtons(), [labels.publishOpen]);
  panel.click(labels.publishOpen);
  assert.deepEqual(publishButtons(), [labels.publishRun]);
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
      "DRY /api/ingest/manifest/apply": (body) => {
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

const edited = {
  code: "A053",
  severity: "warning",
  message: "Edits made in GeoLens will be replaced.",
  fix: "Keep a copy first.",
};
const wider = {
  code: "A057",
  severity: "warning",
  message: "The map will be visible to more people.",
};

function acceptButton(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find(
    (button) => button.textContent === labels.publishAcceptWarnings,
  );
}

function listedWarnings(): (string | null)[] {
  return [...document.querySelectorAll("li")].map((item) => item.textContent);
}

/** Answer an apply or its check with these map messages. */
function mapAnswer(messages: () => unknown[]) {
  return (body: unknown) => {
    const { maps, dry_run } = body as GeoLensManifestRequest;
    return {
      accepted: true,
      dry_run,
      results: [],
      maps: [{ map_key: maps![0].key, action: "update", map_id: "m", messages: messages() }],
    };
  };
}

describe("warnings before a publish", () => {
  beforeEach(() => resetGeoLensPublishCache());

  it("stops on a warning, then publishes once it is accepted, for that publish only", async (t) => {
    const answer = mapAnswer(() => [wider]);
    const panel = await publishPanel(t, answer, undefined, answer);
    panel.publish();
    // Let the check answer.
    await nextTurn();
    assert.equal(panel.maps().length, 0);
    assert.deepEqual(listedWarnings(), ["A057: The map will be visible to more people."]);
    assert.ok(document.body.textContent!.includes(labels.publishWarningsStopped));
    const group = acceptButton()!.closest('[role="group"]')!;
    assert.equal(group.getAttribute("aria-label"), labels.publishWarningsHeading(1));
    assert.equal(document.activeElement === group, true);

    acceptButton()!.click();
    assert.equal(document.activeElement?.getAttribute("role"), "status");
    // Let the second check and the apply answer.
    await nextTurn();
    assert.equal(panel.maps().length, 1);
    assert.equal(acceptButton(), undefined);
    assert.ok(document.body.textContent!.includes(labels.publishDone));

    panel.publish();
    // The earlier acceptance is used up.
    await nextTurn();
    assert.equal(panel.maps().length, 1);
    assert.ok(acceptButton());
  });

  for (const [change, next] of [
    ["another code", { ...edited }],
    ["the same code with another text", { ...wider, message: "Everyone will see the map." }],
  ] as const) {
    it(`asks about every warning again when one is added with ${change}`, async (t) => {
      let messages: unknown[] = [wider];
      const answer = mapAnswer(() => messages);
      const panel = await publishPanel(t, answer, undefined, answer);
      panel.publish();
      // Let the check answer.
      await nextTurn();
      messages = [wider, next];
      acceptButton()!.click();
      // Let the second check answer.
      await nextTurn();
      assert.equal(panel.maps().length, 0);
      assert.equal(listedWarnings().length, 2);
      assert.ok(listedWarnings()[0]!.includes(wider.message));
      assert.ok(listedWarnings()[1]!.includes(next.message));
      acceptButton()!.click();
      // Let the third check and the apply answer.
      await nextTurn();
      assert.equal(panel.maps().length, 1);
    });
  }

  it("offers nothing to accept when another project opened during a dry run", async (t) => {
    let answered = (_: unknown) => {};
    const reply = new Promise((resolve) => (answered = resolve));
    const answer = mapAnswer(() => [wider]);
    const panel = await publishPanel(t, answer, undefined, async (body) => {
      await reply;
      return answer(body);
    });
    panel.click(labels.publishDryRun);
    reopenMap();
    answered(null);
    await t.waitFor(() => assert.equal(panel.name.disabled, false));
    assert.equal(acceptButton(), undefined);
  });

  it("publishes without a question when there are no warnings", async (t) => {
    const answer = mapAnswer(() => [{ code: "A070", severity: "info", message: "Styling kept." }]);
    const panel = await publishPanel(t, answer, undefined, answer);
    panel.publish();
    // Let the check and the apply answer.
    await nextTurn();
    assert.equal(panel.maps().length, 1);
    assert.equal(acceptButton(), undefined);
  });

  for (const differs of ["item", "long item", "text", "fix"]) {
    const once = differs.endsWith("item");
    it(`lists a warning ${once ? "once" : "for each item"} when the ${differs} differs`, async (t) => {
      const fix = "Continue, or keep the current level.";
      const mapAudience = differs === "text" ? "signed-in users" : "everyone";
      const mapFix = differs === "fix" ? "Continue, or ask an administrator." : fix;
      const text = (item: string, audience: string, itemFix: string) => ({
        code: "A057",
        severity: "warning",
        message: `${item} will be visible to ${audience}, more people than now.`,
        fix: itemFix,
      });
      const panel = await publishPanel(
        t,
        () => ({}),
        undefined,
        (body) => {
          const { datasets, maps } = body as GeoLensManifestRequest;
          const [{ key, title }] = datasets;
          return {
            accepted: true,
            dry_run: true,
            results: [
              {
                dataset_key: key,
                action: "update",
                messages: [text(`'${title}'`, "everyone", fix)],
              },
            ],
            maps: [
              {
                map_key: maps![0].key,
                action: "update",
                messages: [text(`The map '${maps![0].name}'`, mapAudience, mapFix)],
              },
            ],
          };
        },
      );
      const name = differs === "long item" ? "x".repeat(501) : layer().name;
      useAppStore.setState({ layers: [layer({ name })] });
      await t.waitFor(() => assert.ok(document.body.textContent!.includes(name)));
      panel.type("Cities");
      panel.publish();
      await t.waitFor(() => assert.ok(acceptButton()));
      const first = `'${name.slice(0, 500)}' will be visible to everyone, more people than now.`;
      const second = `The map 'Cities' will be visible to ${mapAudience}, more people than now.`;
      const expected = once
        ? [
            `${labels.publishMessage("A057", name, first, fix)} ${labels.publishWarningAlsoFor(labels.publishWarningTheMap)}`,
          ]
        : [
            labels.publishMessage("A057", name, first, fix),
            labels.publishMessage("A057", null, second, mapFix),
          ];
      assert.deepEqual(listedWarnings(), expected);
      const heading = labels.publishWarningsHeading(expected.length);
      assert.equal(acceptButton()!.closest('[role="group"]')!.getAttribute("aria-label"), heading);

      const visibility = [...document.querySelectorAll("select")].find((select) =>
        [...select.options].some((option) => option.value === "public"),
      )!;
      visibility.value = "public";
      const { Event } = document.defaultView as unknown as typeof window;
      visibility.dispatchEvent(new Event("change"));
      acceptButton()!.click();
      assert.equal(panel.name.disabled, false, "asks to check the new Visibility first");
      assert.deepEqual(listedWarnings(), expected);
      acceptButton()!.click();
      // The panel hashes and uploads the layer before the apply.
      await t.waitFor(() => assert.equal(panel.maps().length, 1, "every listed item is accepted"));
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
    });
  }

  it("offers a dry run's warnings for acceptance", async (t) => {
    const answer = mapAnswer(() => [wider]);
    const panel = await publishPanel(t, answer, undefined, answer);
    panel.click(labels.publishDryRun);
    // Let the dry run answer.
    await nextTurn();
    assert.equal(panel.maps().length, 0);
    assert.equal(listedWarnings().length, 1);
    acceptButton()!.click();
    // Let the check and the apply answer.
    await nextTurn();
    assert.equal(panel.maps().length, 1);
  });

  for (const moved of [false, true]) {
    it(`${moved ? "doesn't scroll for a user who has moved elsewhere" : "scrolls the accept button into view"}`, async (t) => {
      const answer = mapAnswer(() => [wider]);
      const panel = await publishPanel(t, answer, undefined, answer);
      const scrolled: (string | null)[] = [];
      const { prototype } = (document.defaultView as unknown as typeof window).Element;
      t.mock.method(prototype, "scrollIntoView", function (this: Element) {
        scrolled.push(this.textContent);
      });
      const elsewhere = document.createElement("input");
      document.body.append(elsewhere);
      panel.publish();
      if (moved) elsewhere.focus();
      // Let the check answer.
      await nextTurn();
      assert.ok(acceptButton());
      assert.deepEqual(scrolled, moved ? [] : [labels.publishAcceptWarnings]);
    });
  }

  it("scrolls nowhere when a refused check leaves nothing to accept", async (t) => {
    const refuse = (body: unknown) => {
      const { maps } = body as GeoLensManifestRequest;
      const error = { code: "A099", severity: "error", message: "Refused." };
      return {
        accepted: false,
        dry_run: true,
        maps: [{ map_key: maps![0].key, action: "error", messages: [error, wider] }],
      };
    };
    const panel = await publishPanel(t, refuse, undefined, refuse);
    let scrolled = 0;
    const { prototype } = (document.defaultView as unknown as typeof window).Element;
    t.mock.method(prototype, "scrollIntoView", () => void scrolled++);
    for (const label of [labels.publishRun, labels.publishDryRun]) {
      panel.click(label);
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      assert.ok(document.body.textContent!.includes("A099: Refused."));
      assert.ok(!acceptButton(), "nothing to accept");
      assert.equal(scrolled, 0);
    }
    assert.ok(document.body.textContent!.includes(labels.publishDryRunDone));
    assert.equal(panel.maps().length, 0);
  });

  it("leaves the focus alone when the user has moved elsewhere", async (t) => {
    const answer = mapAnswer(() => [wider]);
    const panel = await publishPanel(t, answer, undefined, answer);
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    panel.publish();
    elsewhere.focus();
    // Let the check answer.
    await nextTurn();
    assert.ok(acceptButton());
    assert.equal(document.activeElement === elsewhere, true);
  });

  const options = (fetchImpl: GeoLensFetch) => ({
    mapName: "Map",
    intent: "published",
    dryRun: false,
    clientVersion: "test",
    fetchImpl,
    pollMs: 0,
    layers: new Map([["layer-1", layer()]]),
  });
  const connection = { baseUrl: SERVER, apiKey: "k" };

  it("names the layer, cancels the upload and keeps the saved keys", async () => {
    const state = { serverUrl: SERVER, mapKey: "map-x", layerKeys: { "layer-1": "data-x" } };
    const plan = planGeoLensPublish(input({ state }));
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job" }),
      "POST /api/jobs/job/cancel": () => ({}),
      "DRY /api/ingest/manifest/apply": () => ({
        accepted: true,
        results: [{ dataset_key: "data-x", action: "update", messages: [edited] }],
      }),
    });
    const result = await runGeoLensPublish(connection, plan, options(fetchImpl));
    assert.equal(result.stopped, "before-publish");
    assert.deepEqual(result.warnings, [
      {
        code: "A053",
        layerId: "layer-1",
        name: "Cities",
        message: edited.message,
        fix: edited.fix,
      },
    ]);
    assert.deepEqual(result.state, state);
    assert.ok(calls.some((call) => call.path === "/api/jobs/job/cancel"));
    assert.ok(!calls.some((call) => call.method === "POST" && call.path.endsWith("/apply")));
  });

  it("stops before the map when a warning appears after the datasets", async () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries[0].datasetKey!;
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job" }),
      "GET /api/jobs/job": () => ({ status: "complete", dataset_id: "d" }),
      "DRY /api/ingest/manifest/apply": (body) =>
        mapAnswer(() => ((body as GeoLensManifestRequest).datasets.length ? [] : [wider]))(body),
      "POST /api/ingest/manifest/apply": (body) =>
        (body as GeoLensManifestRequest).datasets.length
          ? {
              accepted: true,
              results: [{ dataset_key: key, action: "create", job_id: "job" }],
              maps: [
                {
                  map_key: plan.mapKey,
                  action: "error",
                  messages: [{ code: "A052", severity: "error", message: "wait" }],
                },
              ],
            }
          : mapAnswer(() => [wider])(body),
    });
    const applies = () =>
      calls.filter((call) => call.method === "POST" && call.path.endsWith("/apply")).length;
    const stopped = await runGeoLensPublish(connection, plan, options(fetchImpl));
    assert.equal(stopped.stopped, "before-map");
    assert.equal(applies(), 1);
    assert.deepEqual(stopped.state, {
      serverUrl: SERVER,
      mapKey: null,
      layerKeys: { "layer-1": key },
    });

    // Accepting sends the map alone: its dataset is already there.
    const next = planGeoLensPublish(input({ state: stopped.state }));
    const done = await runGeoLensPublish(connection, next, {
      ...options(fetchImpl),
      acceptedWarnings: new Set(stopped.warnings.map(publishWarningId)),
    });
    assert.equal(done.stopped, null);
    assert.equal(done.map?.action, "update");
    assert.equal(calls.filter((call) => call.path === "/api/ingest/upload").length, 1);
  });

  it("saves the map once the warnings of the check before it are accepted too", async () => {
    const column = { code: "A063", severity: "warning", message: "A column is missing." };
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job" }),
      "GET /api/jobs/job": () => ({ status: "complete", dataset_id: "d" }),
      "DRY /api/ingest/manifest/apply": (body) =>
        mapAnswer(() =>
          (body as GeoLensManifestRequest).datasets.length ? [wider] : [wider, column],
        )(body),
      "POST /api/ingest/manifest/apply": (body) => {
        const { datasets, maps } = body as GeoLensManifestRequest;
        if (!datasets.length) return mapAnswer(() => [])(body);
        const wait = { code: "A052", severity: "error", message: "wait" };
        return {
          accepted: true,
          results: [{ dataset_key: datasets[0].key, action: "create", job_id: "job" }],
          maps: [{ map_key: maps![0].key, action: "error", messages: [wait] }],
        };
      },
    });
    let state: GeoLensProjectState | undefined;
    let acceptedWarnings = new Set<string>();
    const stops: unknown[] = [];
    for (let run = 0; run < 3; run++) {
      const plan = planGeoLensPublish(input(state ? { state } : {}));
      const result = await runGeoLensPublish(connection, plan, {
        ...options(fetchImpl),
        acceptedWarnings,
      });
      stops.push([result.stopped, result.warnings.map((warning) => warning.code)]);
      state = result.state;
      acceptedWarnings = new Set(result.warnings.map(publishWarningId));
    }
    assert.deepEqual(stops, [
      ["before-publish", ["A057"]],
      ["before-map", ["A057", "A063"]],
      [null, []],
    ]);
    const saves = calls.filter((c) => c.method === "POST" && c.path.endsWith("/apply"));
    assert.deepEqual(
      saves.map((c) => (c.body as GeoLensManifestRequest).datasets.length),
      [1, 0],
    );
  });

  /** An apply that leaves the map waiting for these dataset results. */
  const datasetsFirst = (results: (key: string) => object, body: unknown) => {
    const { datasets, maps } = body as GeoLensManifestRequest;
    const { key, layers } = maps![0];
    const wait = { code: "A052", severity: "error", message: "wait", layer: layers[0].key };
    return {
      accepted: true,
      results: datasets.map((d) => ({ dataset_key: d.key, ...results(d.key) })),
      maps: [{ map_key: key, action: "error", messages: [wait] }],
    };
  };
  const publishedBefore = async (
    panel: Awaited<ReturnType<typeof publishPanel>>,
    t: TestContext,
  ) => {
    panel.plugin.applyProjectState?.(panel.app, reopenMap("map-x", { "layer-1": "data-x" }));
    useAppStore.setState({ layers: [layer()] });
    panel.type("City parks");
    return async (press: () => void) => {
      press();
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
    };
  };
  const statusText = () =>
    [...document.querySelectorAll("[role=status]")].map((e) => e.textContent).join("|");

  const queued = { ...edited, message: "The queued replacement overwrites the edits.", fix: null };
  const kept = { code: "A056", severity: "warning", message: "Its sharing stays as it is." };
  for (const [outcome, check, save] of [
    ["is saved", [], { action: "update", map_id: "m", messages: [] }],
    ["stops for a map warning", [wider], null],
    [
      "fails",
      [],
      { action: "error", messages: [{ code: "A099", severity: "error", message: "Refused." }] },
    ],
  ] as const) {
    it(`lists the warnings that come with the datasets when the map ${outcome}`, async (t) => {
      const panel = await publishPanel(
        t,
        (body) => {
          const { datasets, maps } = body as GeoLensManifestRequest;
          return datasets.length
            ? datasetsFirst(
                () => ({ action: "update", job_id: "job", messages: [queued, kept] }),
                body,
              )
            : { accepted: true, results: [], maps: [{ map_key: maps![0].key, ...save }] };
        },
        undefined,
        (body) => {
          const { datasets } = body as GeoLensManifestRequest;
          if (!datasets.length) return mapAnswer(() => [...check])(body);
          return {
            accepted: true,
            results: [{ dataset_key: "data-x", action: "update", messages: [edited] }],
          };
        },
      );
      const run = await publishedBefore(panel, t);
      await run(panel.publish);
      assert.equal(listedWarnings().length, 1, "asks about the edits first");
      await run(() => acceptButton()!.click());
      const page = document.body.textContent!;
      assert.ok(page.includes(`A053: Cities: ${queued.message}`));
      assert.ok(page.includes(`A056: Cities: ${kept.message}`));
      assert.ok(statusText().includes(labels.publishLateWarnings(2)));
      assert.equal(!!acceptButton(), check.length > 0);
      if (check.length) assert.deepEqual(listedWarnings(), [`A057: ${wider.message}`]);
      assert.equal(panel.maps().length, check.length ? 1 : 2);
    });
  }

  for (const [state, action] of [
    ["queued", "skip"],
    ["held", "blocked"],
  ] as const) {
    it(`says a layer wasn't published when its ${state} job is refused`, async (t) => {
      const refusal = {
        code: "A056",
        message: "The publish already queued won't replace its data.",
      };
      const panel = await publishPanel(
        t,
        (body) =>
          (body as GeoLensManifestRequest).datasets.length
            ? datasetsFirst(
                () => ({
                  action,
                  job_id: "earlier",
                  dataset_id: "d",
                  message: "Held for review.",
                  messages: [{ ...refusal, severity: "warning" }],
                }),
                body,
              )
            : mapAnswer(() => [])(body),
        undefined,
        (body) =>
          (body as GeoLensManifestRequest).datasets.length
            ? {
                accepted: false,
                results: [
                  {
                    dataset_key: "data-x",
                    action: "error",
                    errors: [refusal.message],
                    messages: [{ ...refusal, severity: "error" }],
                  },
                ],
              }
            : mapAnswer(() => [])(body),
        () => ({ status: "failed", error_message: "The groups would read the new data." }),
      );
      const run = await publishedBefore(panel, t);
      await run(panel.publish);
      const page = document.body.textContent!;
      const reason =
        state === "queued" ? "The groups would read the new data." : "Held for review.";
      assert.ok(page.includes(labels.publishLayerFailed("Cities", reason)));
      assert.ok(page.includes(`A056: Cities: ${refusal.message}`));
      assert.ok(statusText().includes(labels.publishDonePartly));
      assert.ok(statusText().includes(labels.publishLateWarnings(1)));
      for (const said of ["create", "update", "skip"]) {
        assert.ok(!page.includes(labels.publishDatasetAction("Cities", said, false)), said);
      }
      const notes = panel.maps().at(-1)!.loss_report!.items;
      assert.ok(notes.some((item) => item.kind === "upload_failed" && item.detail === reason));

      // Its data isn't on the server, so the next publish uploads it again to the same dataset.
      const uploads = () => panel.calls.filter((c) => c.path === "/api/ingest/upload").length;
      assert.equal(uploads(), 1);
      await run(panel.publish);
      assert.equal(uploads(), 2);
      const sent = panel.calls.filter((c) => c.path.endsWith("/apply")).map((c) => c.body);
      const keys = (sent as GeoLensManifestRequest[]).flatMap((m) => m.datasets.map((d) => d.key));
      assert.deepEqual([...new Set(keys)], ["data-x"]);
    });
  }

  it("waits for a job an earlier publish queued, then saves the map", async () => {
    const plan = planGeoLensPublish(input());
    let polls = 0;
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job" }),
      "POST /api/jobs/job/cancel": () => ({}),
      "GET /api/jobs/earlier": () => ({
        status: ++polls < 2 ? "running" : "complete",
        dataset_id: "d",
      }),
      "POST /api/ingest/manifest/apply": (body) =>
        (body as GeoLensManifestRequest).datasets.length
          ? datasetsFirst(() => ({ action: "skip", job_id: "earlier" }), body)
          : mapAnswer(() => [])(body),
    });
    const result = await runGeoLensPublish(connection, plan, options(fetchImpl));
    assert.equal(polls, 2);
    assert.equal(result.map?.action, "update");
    assert.deepEqual(result.failed, []);
    const map = (calls.at(-1)!.body as GeoLensManifestRequest).maps![0];
    assert.equal(map.layers[0].dataset_key, plan.entries[0].datasetKey);
  });

  for (const [what, answer] of [
    ["a dataset", { results: [{ dataset_key: "data-x", action: "update", messages: [wider] }] }],
    ["the map", { maps: [{ map_key: "map-x", action: "update", messages: [wider] }] }],
  ] as const) {
    it(`stops the first check when ${what} will reach more people`, async () => {
      const state = { serverUrl: SERVER, mapKey: "map-x", layerKeys: { "layer-1": "data-x" } };
      const { fetchImpl, calls } = fakeServer({
        "POST /api/ingest/upload": () => ({ job_id: "job" }),
        "POST /api/jobs/job/cancel": () => ({}),
        "DRY /api/ingest/manifest/apply": () => ({ accepted: true, ...answer }),
      });
      const plan = planGeoLensPublish(input({ state }));
      const result = await runGeoLensPublish(connection, plan, options(fetchImpl));
      assert.equal(result.stopped, "before-publish");
      assert.deepEqual(
        result.warnings.map((warning) => warning.code),
        ["A057"],
      );
      assert.ok(!calls.some((call) => call.method === "POST" && call.path.endsWith("/apply")));
    });
  }

  it("keeps a dataset's warning when a lost layer makes the publish run again", async () => {
    const saved = { serverUrl: SERVER, mapKey: "map-x", layerKeys: { a: "data-a", b: "data-b" } };
    const publish = (layers: GeoLibreLayer[], fetchImpl: GeoLensFetch) =>
      runGeoLensPublish(connection, planGeoLensPublish(input({ layers, state: saved })), {
        ...options(fetchImpl),
        layers: new Map(layers.map((l) => [l.id, l])),
      });
    const [a, b] = [layer({ id: "a" }), layer({ id: "b" })];
    let lost = false;
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job" }),
      "GET /api/jobs/job": () => ({ status: "complete", dataset_id: "d" }),
      "POST /api/ingest/manifest/apply": (body) => {
        const { datasets, maps } = body as GeoLensManifestRequest;
        if (datasets.some((d) => d.key === "data-a")) lost = false;
        if (datasets.length) {
          return datasetsFirst(
            (key) => ({
              action: "update",
              job_id: "job",
              messages: key === "data-b" && lost ? [queued] : [],
            }),
            body,
          );
        }
        const gone = {
          code: "A099",
          severity: "error",
          message: "gone",
          layer: maps![0].layers.find((l) => l.dataset_key === "data-a")!.key,
        };
        return lost
          ? { accepted: true, maps: [{ map_key: "map-x", action: "error", messages: [gone] }] }
          : mapAnswer(() => [])(body);
      },
    });
    await publish([a, b], fetchImpl);
    lost = true;
    const result = await publish([a, { ...b, name: "Changed" }], fetchImpl);
    assert.equal(result.map?.action, "update");
    const said = result.datasets.find((d) => d.datasetKey === "data-b")!.messages;
    assert.deepEqual(
      said.map((m) => m.message),
      [queued.message],
    );
  });

  it("keeps a dataset's warning when the second pass can't upload it again", async () => {
    const saved = { serverUrl: SERVER, mapKey: "map-x", layerKeys: { a: "data-a", b: "data-b" } };
    const [a, b] = [layer({ id: "a" }), layer({ id: "b" })];
    const publish = (layers: GeoLibreLayer[], fetchImpl: GeoLensFetch) =>
      runGeoLensPublish(connection, planGeoLensPublish(input({ layers, state: saved })), {
        ...options(fetchImpl),
        layers: new Map(layers.map((l) => [l.id, l])),
      });
    let uploads = 0;
    const { fetchImpl } = fakeServer({
      // First "a", then "b", then "b" and "a" again in the second pass.
      "POST /api/ingest/upload": () =>
        ++uploads === 3 ? new Response("Too large", { status: 413 }) : { job_id: "job" },
      "GET /api/jobs/job": () => ({ status: "complete", dataset_id: "d" }),
      "POST /api/ingest/manifest/apply": (body) => {
        const { datasets, maps } = body as GeoLensManifestRequest;
        if (datasets[0]?.key === "data-a") {
          return datasetsFirst(() => ({ action: "create", job_id: "job" }), body);
        }
        if (!datasets.length) return mapAnswer(() => [])(body);
        // "b" gets no job, so its data isn't confirmed; "a" was deleted.
        const gone = maps![0].layers.find((l) => l.dataset_key === "data-a")!.key;
        const message = { code: "A099", severity: "error", message: "gone", layer: gone };
        return {
          accepted: true,
          results: [
            { dataset_key: "data-b", action: "update", dataset_id: "d", messages: [queued] },
          ],
          maps: [{ map_key: "map-x", action: "error", messages: [message] }],
        };
      },
    });
    await publish([a], fetchImpl);
    const result = await publish([a, b], fetchImpl);
    assert.deepEqual(
      result.failed.map((f) => f.layerId),
      ["b"],
    );
    const said = result.datasets.find((d) => d.datasetKey === "data-b")?.messages;
    assert.deepEqual(
      said?.map((m) => m.message),
      [queued.message],
    );
  });

  for (const [outcome, answer] of [
    ["fails", () => new Response("Bad gateway", { status: 502 })],
    ["finds a warning", mapAnswer(() => [wider])],
  ] as const) {
    it(`keeps a new dataset's key when a lost layer's second check ${outcome}`, async () => {
      const saved = { serverUrl: SERVER, mapKey: "map-x", layerKeys: { a: "data-a" } };
      const layers = [layer({ id: "a", name: "Lost" }), layer({ id: "b", name: "New" })];
      let lost = false;
      const { fetchImpl, calls } = fakeServer({
        "POST /api/ingest/upload": () => ({ job_id: "job" }),
        "POST /api/jobs/job/cancel": () => ({}),
        "GET /api/jobs/job": () => ({ status: "complete", dataset_id: "d" }),
        "DRY /api/ingest/manifest/apply": (body) =>
          lost && (body as GeoLensManifestRequest).datasets.some((d) => d.key === "data-a")
            ? answer(body)
            : { accepted: true, dry_run: true },
        "POST /api/ingest/manifest/apply": (body) => {
          const { datasets, maps } = body as GeoLensManifestRequest;
          if (datasets.length) {
            return datasetsFirst(() => ({ action: "create", job_id: "job" }), body);
          }
          if (!lost) return mapAnswer(() => [])(body);
          const gone = maps![0].layers.find((l) => l.dataset_key === "data-a")!.key;
          const message = { code: "A099", severity: "error", message: "gone", layer: gone };
          return {
            accepted: true,
            maps: [{ map_key: "map-x", action: "error", messages: [message] }],
          };
        },
      });
      const publish = (sent: GeoLibreLayer[], state: GeoLensProjectState) => {
        const plan = planGeoLensPublish(input({ layers: sent, state }));
        return runGeoLensPublish(connection, plan, {
          ...options(fetchImpl),
          layers: new Map(sent.map((l) => [l.id, l])),
        });
      };
      await publish(layers.slice(0, 1), saved);
      lost = true;
      const result = await publish(layers, saved);
      const sent = calls
        .filter((c) => c.method === "POST" && c.path.endsWith("/apply"))
        .flatMap((c) => (c.body as GeoLensManifestRequest).datasets.map((d) => d.key));
      assert.equal(sent.length, 2);
      assert.deepEqual(result.state, { ...saved, layerKeys: { a: "data-a", b: sent[1] } });
      assert.deepEqual(
        result.failed.map((f) => f.name),
        ["Lost"],
      );
      const warned = outcome === "finds a warning";
      assert.equal(result.stopped, warned ? "before-map" : null);
      assert.equal(result.warnings.length, warned ? 1 : 0);
      assert.equal(result.error !== null, !warned);

      // The next publish sends only the lost layer again.
      lost = false;
      await publish(layers, result.state);
      const uploads = calls.filter((c) => c.path === "/api/ingest/upload").length;
      assert.equal(uploads, 4, "one for each layer, then the lost one twice");
    });
  }

  for (const [outcome, answer] of [
    ["fails", () => new Response("Bad gateway", { status: 502 })],
    ["finds a warning", mapAnswer(() => [wider])],
  ] as const) {
    it(`says nothing was published when only a lost layer is sent again and its check ${outcome}`, async (t) => {
      let lost = false;
      const gone = { code: "A099", severity: "error", message: "gone", layer: "" };
      const panel = await publishPanel(
        t,
        (body) => {
          const { datasets, maps } = body as GeoLensManifestRequest;
          if (datasets.length) {
            return datasetsFirst(() => ({ action: "skip" }), body);
          }
          if (!lost) return mapAnswer(() => [])(body);
          const { key } = maps![0].layers.find((l) => l.dataset_key === "data-x")!;
          const messages = [{ ...gone, layer: key }];
          return {
            accepted: true,
            maps: [{ map_key: maps![0].key, action: "error", messages }],
          };
        },
        undefined,
        (body) =>
          lost && (body as GeoLensManifestRequest).datasets.length
            ? answer(body)
            : { accepted: true, dry_run: true },
      );
      const run = await publishedBefore(panel, t);
      useAppStore.setState({ layers: [layer(), layer({ id: "layer-2", name: "Unchanged" })] });
      await t.waitFor(() => assert.ok(document.body.textContent!.includes("Unchanged")));
      await run(panel.publish);
      assert.ok(statusText().includes(labels.publishDone));
      lost = true;
      await run(panel.publish);
      const page = document.body.textContent!;
      if (outcome === "fails") {
        assert.ok(statusText().includes(labels.publishNothing));
        const alerts = [...document.querySelectorAll("[role=alert]")].map((e) => e.textContent);
        const reason = alerts.find((text) => text?.includes("502"));
        assert.ok(reason);
        assert.ok(!reason.includes("What was already published"));
      } else {
        assert.ok(statusText().includes(labels.publishWarningsStopped));
        assert.ok(acceptButton());
        assert.ok(!page.includes("Cities: not published"));
      }
    });
  }

  it("says a dataset was published when the second pass only fails for a lost layer", async (t) => {
    let lost = false;
    let uploads = 0;
    const panel = await publishPanel(
      t,
      (body) => {
        const { datasets, maps } = body as GeoLensManifestRequest;
        if (datasets.length) {
          const result = lost ? { action: "update", job_id: "job" } : { action: "skip" };
          return datasetsFirst(() => result, body);
        }
        if (!lost) return mapAnswer(() => [])(body);
        const { key } = maps![0].layers.find((l) => l.dataset_key === "data-x")!;
        const gone = { code: "A099", severity: "error", message: "gone", layer: key };
        return {
          accepted: true,
          maps: [{ map_key: maps![0].key, action: "error", messages: [gone] }],
        };
      },
      // Both layers, then the edited one, then the lost one in the second pass.
      () => (++uploads === 4 ? new Response("Too large", { status: 413 }) : { job_id: "job" }),
    );
    const run = await publishedBefore(panel, t);
    const show = async (name: string) => {
      useAppStore.setState({ layers: [layer(), layer({ id: "layer-2", name })] });
      await t.waitFor(() => assert.ok(document.body.textContent!.includes(name)));
    };
    await show("Before");
    await run(panel.publish);
    assert.ok(statusText().includes(labels.publishDone));
    lost = true;
    await show("Edited");
    await run(panel.publish);
    assert.equal(uploads, 4);
    assert.ok(statusText().includes(labels.publishMapFailed));
    const page = document.body.textContent!;
    assert.ok(page.includes(labels.publishDatasetAction("Edited", "update", false)));
    assert.ok(page.includes("Cities: not published"));
  });

  for (const refused of ["everything", "the map"] as const) {
    it(`reports a check that refuses ${refused} instead of asking about its warning`, async (t) => {
      const error = { code: "A099", severity: "error", message: "Refused." };
      const panel = await publishPanel(
        t,
        (body) => datasetsFirst(() => ({ action: "update", job_id: "job" }), body),
        undefined,
        (body) => {
          const { datasets, maps } = body as GeoLensManifestRequest;
          if (datasets.length && refused === "the map") return { accepted: true, dry_run: true };
          const [{ key, layers }] = maps!;
          // The map waits for a dataset that was refused, as for one being ingested.
          const wait = { code: "A052", severity: "error", message: "wait", layer: layers[0].key };
          return {
            accepted: false,
            dry_run: true,
            results: datasets.map((d) => ({
              dataset_key: d.key,
              action: "error",
              errors: [error.message],
              messages: [error, edited],
            })),
            maps: [
              {
                map_key: key,
                action: "error",
                messages: [datasets.length ? wait : error, wider],
              },
            ],
          };
        },
      );
      const run = await publishedBefore(panel, t);
      await run(panel.publish);
      assert.ok(!acceptButton(), "nothing to accept");
      assert.equal(panel.maps().length, refused === "the map" ? 1 : 0);
      const page = document.body.textContent!;
      assert.ok(page.includes(`A057: ${wider.message}`));
      if (refused === "the map") {
        assert.ok(page.includes(`A099: ${error.message}`));
        assert.ok(statusText().includes(labels.publishMapFailed));
      } else {
        assert.equal(panel.calls.filter((call) => call.path.endsWith("/apply")).length, 1);
        assert.ok(statusText().includes(labels.publishNothing));
        assert.ok(page.includes(labels.publishLayerFailed("Cities", error.message)));
        assert.ok(panel.calls.some((call) => call.path === "/api/jobs/job/cancel"));

        await run(() => panel.click(labels.publishDryRun));
        assert.ok(statusText().includes(labels.publishDryRunDone));
        assert.ok(!acceptButton(), "nothing to accept after a dry run");
      }
    });
  }

  it("announces an error as an alert", async (t) => {
    const refuse = () => new Response("Bad gateway", { status: 502 });
    const panel = await publishPanel(t, refuse, undefined, refuse);
    panel.publish();
    await t.waitFor(() => assert.equal(panel.name.disabled, false));
    const alerts = [...document.querySelectorAll("[role=alert]")].map((e) => e.textContent);
    assert.ok(alerts.some((text) => text?.includes("502")));
  });

  it("moves the focus to the status during a run and back to the button after it", async (t) => {
    let answered = (_: unknown) => {};
    const panel = await publishPanel(
      t,
      mapAnswer(() => []),
      undefined,
      () => new Promise((resolve) => (answered = resolve)),
    );
    const find = (text: string) =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === text)!;
    const focused = (text: string) => document.activeElement === find(text);
    for (const label of [labels.publishDryRun, labels.publishRun]) {
      find(label).focus();
      panel.click(label);
      assert.equal(document.activeElement?.getAttribute("role"), "status");
      assert.ok(statusText().includes(labels.publishApplying));
      // Let the request go out before it is answered.
      await nextTurn();
      answered({ accepted: true });
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      assert.equal(focused(label), true);
    }
    find(labels.publishRun).focus();
    panel.publish();
    await nextTurn();
    find(labels.publishCancel).focus();
    panel.click(labels.publishCancel);
    answered({ accepted: true });
    await t.waitFor(() => assert.equal(panel.name.disabled, false));
    assert.equal(focused(labels.publishRun), true);
  });

  it("ignores Enter while it is held down on the publish buttons", async (t) => {
    await publishPanel(
      t,
      mapAnswer(() => []),
    );
    const { KeyboardEvent: Key } = document.defaultView as unknown as typeof window;
    for (const label of [labels.publishDryRun, labels.publishRun, labels.publishCancel]) {
      const target = [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
      const press = (repeat: boolean) =>
        target.dispatchEvent(
          new Key("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true }),
        );
      assert.equal(press(false), true);
      assert.equal(press(true), false);
    }
  });

  it("doesn't take an acceptance for one layer as one for another", async () => {
    const layers = [layer({ id: "a" }), layer({ id: "b" })];
    const plan = planGeoLensPublish(input({ layers }));
    const [first, second] = plan.entries;
    let warned = [first];
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job" }),
      "POST /api/jobs/job/cancel": () => ({}),
      "DRY /api/ingest/manifest/apply": () => ({
        accepted: true,
        results: warned.map((entry) => ({
          dataset_key: entry.datasetKey,
          action: "update",
          messages: [edited],
        })),
      }),
    });
    const both = { ...options(fetchImpl), layers: new Map(layers.map((l) => [l.id, l])) };
    const stopped = await runGeoLensPublish(connection, plan, both);
    warned = [second];
    const again = await runGeoLensPublish(connection, plan, {
      ...both,
      acceptedWarnings: new Set(stopped.warnings.map(publishWarningId)),
    });
    assert.equal(again.stopped, "before-publish");
    assert.deepEqual(
      again.warnings.map((warning) => warning.layerId),
      [second.layerId],
    );
    assert.ok(!calls.some((call) => call.method === "POST" && call.path.endsWith("/apply")));
  });

  it("treats a failed check as a refusal, since nothing was sent to publish", async () => {
    const plan = planGeoLensPublish(input());
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job" }),
      "POST /api/jobs/job/cancel": () => ({}),
      "DRY /api/ingest/manifest/apply": () => new Response("Bad gateway", { status: 502 }),
    });
    await assert.rejects(
      runGeoLensPublish(connection, plan, options(fetchImpl)),
      (error: unknown) => !(error instanceof GeoLensPublishUnknownOutcomeError),
    );
    assert.ok(calls.some((call) => call.path === "/api/jobs/job/cancel"));
  });
});

describe("sharing with groups", () => {
  beforeEach(() => resetGeoLensPublishCache());

  const groupsSelect = () =>
    [...document.querySelectorAll("label")]
      .find((label) => label.textContent!.startsWith(labels.publishGroups))!
      .querySelector("select")!;
  const choose = (value: string) => {
    const select = groupsSelect();
    select.value = value;
    changed(select);
  };
  const changed = (control: HTMLElement) =>
    control.dispatchEvent(
      new (document.defaultView as unknown as typeof window).Event("change", { bubbles: true }),
    );
  const box = (name: string) =>
    [...document.querySelectorAll("label")]
      .find((label) => label.textContent === name)!
      .querySelector("input")!;
  const check = (name: string, checked = true) => {
    box(name).checked = checked;
    changed(box(name));
  };
  const alerts = () =>
    [...document.querySelectorAll('[role="alert"]')].map((e) => e.textContent).join("");
  const saved = (body: unknown) => {
    const { maps, datasets } = body as GeoLensManifestRequest;
    return {
      accepted: true,
      results: datasets.map((d) => ({ dataset_key: d.key, action: "skip" })),
      maps: [{ map_key: maps![0].key, action: "update", map_id: "m", messages: [] }],
    };
  };

  it("leaves groups out unless the user changes them, then goes back to that", async (t) => {
    const panel = await publishPanel(t, saved);
    useAppStore.setState({ layers: [layer()] });
    const publish = async () => {
      panel.publish();
      // The panel hashes and uploads the layer before the apply.
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      return panel.calls.filter((c) => c.method === "POST" && c.path.endsWith("/apply")).at(-1)!
        .body as GeoLensManifestRequest;
    };
    const first = await publish();
    assert.equal("groups" in first.maps![0], false);
    assert.equal("groups" in first.datasets[0], false);

    choose("choose");
    check("Roads");
    const chosen = await publish();
    assert.deepEqual(chosen.maps![0].groups, ["g-roads"]);
    assert.deepEqual(chosen.datasets[0].groups, ["g-roads"], "an unchanged layer is sent again");

    assert.equal(groupsSelect().value, "");
    assert.equal(box("Roads").checked, false);
    const later = await publish();
    assert.equal("groups" in later.maps![0], false);

    choose("none");
    assert.deepEqual((await publish()).maps![0].groups, []);
  });

  it("says what groups change, and what they don't, before they are replaced", async (t) => {
    await publishPanel(t, saved);
    const hint = () =>
      [...document.querySelectorAll("div")].find((e) => e.textContent === labels.publishGroupsHint)!
        .style.display;
    assert.match(labels.publishGroupsHint, /every other group is removed/i);
    assert.match(labels.publishGroupsHint, /not listed/);
    assert.match(labels.publishGroupsHint, /Only Private limits access/);
    assert.equal(hint(), "none");
    for (const setting of ["choose", "none"]) {
      choose(setting);
      assert.equal(hint(), "");
    }
  });

  for (const failure of ["upload", "item", "import"] as const) {
    it(`says that a published layer keeps its groups when its ${failure} fails`, async (t) => {
      let failing = false;
      const refused = (body: unknown) => {
        const { maps = [], datasets } = body as GeoLensManifestRequest;
        const refusal = { action: "error", errors: ["Refused."], messages: [] };
        return {
          accepted: true,
          results: datasets.map((d) => ({
            dataset_key: d.key,
            job_id: "earlier",
            action: "update",
            ...(failing && failure === "item" ? refusal : {}),
          })),
          maps: maps.map((m) => ({ map_key: m.key, action: "update", map_id: "m", messages: [] })),
        };
      };
      const panel = await publishPanel(
        t,
        refused,
        () =>
          failing && failure === "upload"
            ? new Response("Too large", { status: 413 })
            : { job_id: "job" },
        undefined,
        () =>
          failing && failure === "import"
            ? { status: "failed", error_message: "Bad data." }
            : { status: "complete", dataset_id: "d" },
      );
      useAppStore.setState({ layers: [layer({ name: "Trails" })] });
      const publish = async (groups: string) => {
        choose(groups);
        panel.publish();
        await t.waitFor(() => assert.equal(panel.name.disabled, false));
        return document.body.textContent!;
      };
      const failed = "Trails: not published";
      const kept = labels.publishLayerKeepsGroups("Trails");
      failing = true;
      const unpublished = await publish("none");
      assert.ok(unpublished.includes(failed) && !unpublished.includes(kept), "no dataset yet");
      failing = false;
      assert.ok(!(await publish("none")).includes(kept));
      failing = true;
      const geojson = { ...points, features: [...points.features, ...points.features] };
      useAppStore.setState({ layers: [layer({ name: "Trails", geojson })] });
      const current = await publish("");
      assert.ok(current.includes(failed) && !current.includes(kept), "groups weren't sent");
      const regrouped = await publish("none");
      assert.ok(regrouped.includes(failed) && regrouped.includes(kept), regrouped);
    });
  }

  it("says that GeoLens leaves the groups of a layer it skips as unchanged", async (t) => {
    let action = "skip";
    const panel = await publishPanel(t, (body) => {
      const answer = saved(body);
      return { ...answer, results: answer.results.map((r) => ({ ...r, action, dataset_id: "d" })) };
    });
    useAppStore.setState({ layers: [layer()] });
    const publish = async (groups: string) => {
      choose(groups);
      panel.publish();
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      return document.body.textContent!.includes(labels.publishUnchangedKeepGroups);
    };
    assert.equal(await publish("none"), true);
    assert.equal(await publish(""), false, "groups weren't sent");
    action = "update";
    assert.equal(await publish("none"), false, "the dataset took the groups");
  });

  it("shares a map saved after its datasets with the chosen groups", async (t) => {
    const panel = await publishPanel(t, (body) => {
      const { datasets, maps } = body as GeoLensManifestRequest;
      if (!datasets.length) return saved(body);
      const wait = { code: "A052", severity: "error", message: "wait" };
      return {
        accepted: true,
        results: datasets.map((d) => ({ dataset_key: d.key, action: "create", job_id: "job" })),
        maps: [{ map_key: maps![0].key, action: "error", messages: [wait] }],
      };
    });
    useAppStore.setState({ layers: [layer()] });
    choose("choose");
    check("Parks");
    panel.publish();
    await t.waitFor(() => assert.equal(panel.name.disabled, false));
    const sent = panel.calls.filter((call) => call.path === "/api/ingest/manifest/apply");
    assert.deepEqual(
      sent.map((call) => {
        const { datasets, maps } = call.body as GeoLensManifestRequest;
        return [call.method, datasets.length, maps![0].groups];
      }),
      [
        ["DRY", 1, ["g-parks"]],
        ["POST", 1, ["g-parks"]],
        ["DRY", 0, ["g-parks"]],
        ["POST", 0, ["g-parks"]],
      ],
    );
  });

  it("shows a group's new name after a reconnect and keeps it checked", async (t) => {
    let offered: unknown[] = serverGroups;
    const panel = await publishPanel(t, saved, undefined, undefined, undefined, () => offered);
    choose("choose");
    check("Parks");
    // The server lists groups by name, so the renamed one moves.
    offered = [serverGroups[1], { id: "g-parks", name: "Trails" }];
    await panel.connect();
    assert.equal(groupsSelect().value, "choose");
    assert.equal(box("Trails").checked, true);
    assert.equal(box("Roads").checked, false);
    panel.publish();
    await t.waitFor(() => assert.equal(panel.maps().length, 1));
    assert.deepEqual(panel.maps()[0].groups, ["g-parks"]);
  });

  it("keeps the choice through a dry run and a reconnect", async (t) => {
    const panel = await publishPanel(t, saved, undefined, saved);
    choose("choose");
    check("Parks");
    panel.click(labels.publishDryRun);
    await t.waitFor(() => assert.equal(panel.name.disabled, false));
    assert.equal(groupsSelect().value, "choose");
    await panel.connect();
    assert.equal(groupsSelect().value, "choose");
    assert.equal(box("Parks").checked, true);
    panel.publish();
    await t.waitFor(() => assert.equal(panel.maps().length, 1));
    assert.deepEqual(panel.maps()[0].groups, ["g-parks"]);
  });

  it("forgets the choice on another server or key that offers the same group ids", async (t) => {
    const panel = await publishPanel(t, saved);
    const pick = () => {
      choose("choose");
      check("Parks");
    };
    pick();
    await panel.connect("https://other.example.com");
    assert.equal(groupsSelect().value, "");
    assert.equal(box("Parks").checked, false);
    pick();
    document.querySelector<HTMLInputElement>('input[type="password"]')!.value = "another-key";
    await panel.connect("https://other.example.com");
    assert.equal(groupsSelect().value, "");
    assert.equal(box("Parks").checked, false);
  });

  it("asks for a group instead of removing them all when none is checked", async (t) => {
    const panel = await publishPanel(t, saved);
    panel.plugin.applyProjectState?.(panel.app, reopenMap());
    panel.type("City parks");
    panel.publish();
    const page = () => document.body.textContent!;
    await t.waitFor(() => assert.ok(page().includes(labels.publishDone)));
    choose("choose");
    panel.publish();
    assert.equal(panel.name.disabled, false);
    assert.ok(!page().includes(labels.publishDone), "the earlier outcome is cleared");
    const alert = [...document.querySelectorAll('[role="alert"]')].map((e) => e.textContent);
    assert.ok(alert.includes(labels.publishGroupsRequired));
    assert.equal(document.activeElement === box("Parks"), true);
    assert.equal(panel.maps().length, 1);
  });

  it("clears the message about the groups once the choice can be sent", async (t) => {
    let offered: unknown[] = serverGroups;
    const panel = await publishPanel(t, saved, undefined, undefined, undefined, () => offered);
    const refuse = () => {
      choose("choose");
      panel.publish();
      assert.equal(alerts(), labels.publishGroupsRequired);
    };
    refuse();
    check("Parks");
    assert.equal(alerts(), "");

    check("Parks", false);
    refuse();
    choose("none");
    assert.equal(alerts(), "");

    refuse();
    // The groups offered to another account start from Keep current.
    offered = serverGroups.slice(0, 1);
    panel.click(labels.connect);
    await t.waitFor(() => assert.equal(groupsSelect().value, ""));
    assert.equal(alerts(), "");
  });

  it("clears the message about too many groups at the limit", async (t) => {
    const many = Array.from({ length: 102 }, (_, i) => ({ id: `g-${i}`, name: `Group ${i}` }));
    const panel = await publishPanel(t, saved, undefined, undefined, undefined, () => many);
    choose("choose");
    for (const { name } of many) check(name);
    panel.publish();
    const tooMany = labels.publishGroupsTooMany(100);
    assert.equal(alerts(), tooMany);
    check("Group 0", false);
    assert.equal(alerts(), tooMany, "still one too many");
    check("Group 1", false);
    assert.equal(alerts(), "");
  });

  it("keeps another error when the groups change", async (t) => {
    const refuse = () => new Response("Bad gateway", { status: 502 });
    const panel = await publishPanel(t, refuse, undefined, refuse);
    panel.publish();
    await t.waitFor(() => assert.ok(alerts().includes("502")));
    choose("choose");
    check("Parks");
    assert.ok(alerts().includes("502"));
  });

  it("keeps the choice for the accept button after a warning", async (t) => {
    const panel = await publishPanel(
      t,
      saved,
      undefined,
      mapAnswer(() => [wider]),
    );
    choose("choose");
    check("Parks");
    panel.publish();
    // Let the check answer.
    await nextTurn();
    assert.equal(panel.maps().length, 0);
    acceptButton()!.click();
    // Let the second check and the apply answer.
    await nextTurn();
    assert.deepEqual(panel.maps()[0].groups, ["g-parks"]);
  });

  it("asks to check the settings when the groups changed after the warnings", async (t) => {
    const warn = mapAnswer(() => [wider]);
    const panel = await publishPanel(t, saved, undefined, warn);
    check("Parks");
    for (const change of [() => choose("choose"), () => check("Roads"), () => choose("none")]) {
      panel.publish();
      await t.waitFor(() => assert.ok(acceptButton()));
      change();
      const sent = panel.calls.length;
      acceptButton()!.click();
      assert.equal(panel.name.disabled, false, "no run started");
      assert.equal(panel.calls.length, sent);
      assert.ok(document.body.textContent!.includes(labels.publishListChanged));
    }
    acceptButton()!.click();
    await t.waitFor(() => assert.equal(panel.maps().length, 1));
    assert.deepEqual(panel.maps()[0].groups, []);
  });

  it("forgets the choice when another project opens", async (t) => {
    const panel = await publishPanel(t, saved);
    choose("choose");
    check("Parks");
    const link = reopenMap();
    panel.plugin.applyProjectState?.(panel.app, link);
    panel.type("City parks");
    panel.publish();
    // Let the check and the apply answer.
    await nextTurn();
    assert.equal(panel.maps()[0].key, link.mapKey);
    assert.equal("groups" in panel.maps()[0], false);
  });
});

describe("the description and tags", () => {
  beforeEach(() => resetGeoLensPublishCache());

  const field = (label: string) =>
    [...document.querySelectorAll("label")]
      .find((element) => element.textContent === label)!
      .querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!;
  const saved = (body: unknown) => {
    const { maps, datasets } = body as GeoLensManifestRequest;
    return {
      accepted: true,
      results: datasets.map((d) => ({ dataset_key: d.key, action: "skip" })),
      maps: [{ map_key: maps![0].key, action: "update", map_id: "m", messages: [] }],
    };
  };
  const open = async (t: TestContext, upload?: () => unknown) => {
    const panel = await publishPanel(t, saved, upload);
    useAppStore.setState({ layers: [layer()] });
    const publish = async () => {
      panel.publish();
      // The panel hashes and uploads the layer before the apply.
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      return panel.calls.filter((c) => c.method === "POST" && c.path.endsWith("/apply")).at(-1)!
        .body as GeoLensManifestRequest;
    };
    return { panel, publish };
  };

  it("sends no key for an empty field, which would clear it on the server", async (t) => {
    const { publish } = await open(t);
    field(labels.publishDescription).value = "  ";
    field(labels.publishTags).value = " , ";
    const { maps, datasets } = await publish();
    assert.equal("description" in maps![0], false);
    assert.equal(datasets.length, 1);
    assert.equal("metadata" in datasets[0], false);
  });

  it("puts the description on the map and the tags on the uploaded datasets", async (t) => {
    const { publish } = await open(t);
    await publish();
    field(labels.publishDescription).value = " Parks by district ";
    field(labels.publishTags).value = "parks, open space,,parks";
    const { maps, datasets } = await publish();
    assert.equal(maps![0].description, "Parks by district");
    assert.equal("metadata" in maps![0], false);
    assert.equal(datasets.length, 1, "new tags send an unchanged layer again");
    assert.deepEqual(datasets[0].metadata, { tags: ["parks", "open space"] });
    assert.equal("description" in datasets[0], false);
  });

  it("tells one tag with a separator in it from two tags", async (t) => {
    const { publish } = await open(t);
    field(labels.publishTags).value = "parks|trails";
    assert.equal((await publish()).datasets.length, 1);
    field(labels.publishTags).value = "parks, trails";
    const { datasets } = await publish();
    assert.deepEqual(datasets[0]?.metadata, { tags: ["parks", "trails"] });
  });

  it("keeps the description in the request that saves the map after its datasets", () => {
    const plan = planGeoLensPublish(input());
    const { maps } = buildGeoLensManifest(plan, {
      mapName: "Map",
      description: "Parks by district",
      tags: ["parks"],
      intent: "published",
      dryRun: false,
      mapOnly: true,
      sources: {},
      referenceKeys: new Set([plan.entries[0].datasetKey!]),
      clientVersion: "test",
    });
    assert.equal(maps![0].description, "Parks by district");
  });

  it("sends nothing when a tag is too long for the server", async (t) => {
    const { panel } = await open(t);
    const start = panel.calls.length;
    field(labels.publishTags).value = `parks, ${"x".repeat(101)}`;
    panel.publish();
    assert.ok(document.body.textContent!.includes(labels.publishTagTooLong(100)));
    assert.equal(document.activeElement === field(labels.publishTags), true);
    assert.equal(panel.calls.length, start);

    const type = (value: string) => {
      field(labels.publishTags).value = value;
      const { Event } = document.defaultView as unknown as typeof window;
      field(labels.publishTags).dispatchEvent(new Event("input"));
    };
    type("x".repeat(101));
    assert.ok(document.body.textContent!.includes(labels.publishTagTooLong(100)), "still too long");
    type("parks");
    assert.ok(!document.body.textContent!.includes(labels.publishTagTooLong(100)));
  });

  it("says that GeoLens leaves the tags of a layer it skips as unchanged", async (t) => {
    let action = "skip";
    const panel = await publishPanel(t, (body) => {
      const answer = saved(body);
      return { ...answer, results: answer.results.map((r) => ({ ...r, action, dataset_id: "d" })) };
    });
    useAppStore.setState({ layers: [layer()] });
    const publish = async (tags: string) => {
      field(labels.publishTags).value = tags;
      panel.publish();
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      const page = document.body.textContent!;
      assert.ok(!page.includes(labels.publishUnchangedKeepGroups), "no groups were sent");
      return page.includes(labels.publishUnchangedKeepTags);
    };
    assert.equal(await publish("parks"), true);
    assert.equal(await publish("parks"), true, "not even uploaded the second time");
    assert.equal(await publish(""), false, "tags weren't sent");
    action = "update";
    assert.equal(await publish("parks, trails"), false, "the dataset took the tags");
  });

  it("says that a published layer got no tags when its upload fails", async (t) => {
    let failing = false;
    const { panel } = await open(t, () =>
      failing ? new Response("Too large", { status: 413 }) : { job_id: "job" },
    );
    const publish = async (tags: string, name = "Trails") => {
      field(labels.publishTags).value = tags;
      useAppStore.setState({ layers: [layer({ name })] });
      await t.waitFor(() => assert.ok(document.body.textContent!.includes(name)));
      panel.publish();
      // The panel hashes and uploads the layer before the apply.
      await t.waitFor(() => assert.equal(panel.name.disabled, false));
      return document.body.textContent!;
    };
    const missed = labels.publishLayerTagsNotAdded("Trails");
    assert.ok(!(await publish("parks")).includes(missed));
    failing = true;
    const tagged = await publish("parks, trails");
    assert.ok(tagged.includes("Trails: not published") && tagged.includes(missed), tagged);
    assert.ok(!tagged.includes(labels.publishLayerKeepsGroups("Trails")), "no groups were sent");
    const renamed = await publish("", "Paths");
    assert.ok(renamed.includes("Paths: not published"));
    assert.ok(!renamed.includes(labels.publishLayerTagsNotAdded("Paths")), "no tags were sent");
  });

  it("asks to check the settings when the name, description or tags changed after the warnings", async (t) => {
    const panel = await publishPanel(
      t,
      saved,
      undefined,
      mapAnswer(() => [wider]),
    );
    panel.publish();
    await t.waitFor(() => assert.ok(acceptButton()));
    for (const change of [
      () => (field(labels.publishTags).value = "parks"),
      () => (field(labels.publishDescription).value = "Parks by district"),
      // The map name follows the project's name until someone edits it.
      () => useAppStore.setState({ projectName: "Town parks" }),
      () => panel.type("City parks"),
    ]) {
      change();
      const sent = panel.calls.length;
      acceptButton()!.click();
      assert.equal(panel.name.disabled, false, "no run started");
      assert.equal(panel.calls.length, sent);
      assert.ok(document.body.textContent!.includes(labels.publishListChanged));
    }
    acceptButton()!.click();
    await t.waitFor(() => assert.equal(panel.maps().length, 1));
    assert.equal(panel.maps()[0].description, "Parks by district");
    assert.equal(panel.maps()[0].name, "City parks");
  });

  it("publishes at once when none of them changed after the warnings", async (t) => {
    const panel = await publishPanel(
      t,
      saved,
      undefined,
      mapAnswer(() => [wider]),
    );
    field(labels.publishTags).value = "parks";
    field(labels.publishDescription).value = "Parks by district";
    panel.type("City parks");
    panel.publish();
    await t.waitFor(() => assert.ok(acceptButton()));
    acceptButton()!.click();
    await t.waitFor(() => assert.equal(panel.maps().length, 1));
  });

  it("forgets both when another project opens", async (t) => {
    await open(t);
    field(labels.publishDescription).value = "Parks by district";
    field(labels.publishTags).value = "parks";
    reopenMap();
    assert.equal(field(labels.publishDescription).value, "");
    assert.equal(field(labels.publishTags).value, "");
    assert.equal(field(labels.publishDescription).required, false);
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
        me: { permissions: ["upload"], groups: [...serverGroups, { name: "no id" }, null] },
      }),
    });
    const caps = await fetchPublishCapabilities({ baseUrl: SERVER }, fetchImpl);
    assert.equal(caps.publishContract, 2);
    assert.equal(caps.maxFileSizeBytes, 1000);
    assert.deepEqual(caps.basemaps, [{ id: "openfreemap-dark", name: "Dark" }]);
    assert.equal(caps.canUpload, true);
    assert.deepEqual(caps.groups, serverGroups);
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
    const apply = (body: unknown) => {
      lastManifest = body as typeof lastManifest;
      return {
        accepted: true,
        results: lastManifest!.datasets.length
          ? [{ dataset_key: "geolibre-x", action: "skip", job_id: "job-old", message: "" }]
          : [],
        maps: [{ map_key: "geolibre-map-x", action: "update", map_id: "m", messages: [] }],
      };
    };
    const { fetchImpl } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: `job-${++uploads}` }),
      "POST /api/ingest/manifest/apply": apply,
      "DRY /api/ingest/manifest/apply": apply,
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
    const fetchImpl: GeoLensFetch = async (url, init) => {
      if (url.endsWith("/api/ingest/upload"))
        return { ok: true, status: 201, json: async () => ({ job_id: "j" }) };
      if (isCheck(init)) return { ok: true, status: 200, json: checkAnswer };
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
    const fetchImpl: GeoLensFetch = async (url, init) => {
      if (url.endsWith("/api/ingest/upload"))
        return { ok: true, status: 201, json: async () => ({ job_id: "j" }) };
      if (isCheck(init)) return { ok: true, status: 200, json: checkAnswer };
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
        if (isCheck(init)) return ok({ accepted: true, dry_run: true });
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
