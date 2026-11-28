import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, type LayerStyle } from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import {
  fetchPublishCapabilities,
  parseManifestResponse,
  type GeoLensFetch,
  type GeoLensHttpResponse,
} from "../packages/plugins/src/plugins/geolens-api";
import type { GeoLensProjectState } from "../packages/plugins/src/plugins/geolens-project-state";
import {
  buildGeoLensManifest,
  geoJsonForUpload,
  mapLayerKey,
  matchBasemap,
  planGeoLensPublish,
  publicationIntent,
  runGeoLensPublish,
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
    return { ok: true, status: 200, json: async () => out } as GeoLensHttpResponse;
  };
  return { fetchImpl, calls };
}

describe("runGeoLensPublish", () => {
  it("uploads, waits for the job and sends the map again", async () => {
    const plan = planGeoLensPublish(input());
    const key = plan.entries[0].datasetKey!;
    let applies = 0;
    let polls = 0;
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/upload": () => ({ job_id: "job-1" }),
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

  it("dry-runs without uploading and keeps the saved state", async () => {
    const plan = planGeoLensPublish(input());
    const { fetchImpl, calls } = fakeServer({
      "POST /api/ingest/manifest/apply": (body) => {
        const manifest = body as { dry_run: boolean; datasets: { sources: { uri: string }[] }[] };
        assert.equal(manifest.dry_run, true);
        assert.match(manifest.datasets[0].sources[0].uri, /\.geojson$/);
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
    assert.ok(!calls.some((c) => c.path === "/api/ingest/upload"));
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
    // Both failed, so there is nothing left to send as a map.
    assert.equal(applies, 1);
    assert.equal(secondLayers.length, 0);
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
        { dataset_key: "k", action: "weird", job_id: 5, links: { page: "p" } },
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
    assert.equal(parsed.datasets[0].pageUrl, "p");
    assert.equal(parsed.maps[0].messages[0].severity, "info");
  });
});
