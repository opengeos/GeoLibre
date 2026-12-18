import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LayerType,
} from "@geolibre/core";
import {
  createOfflineDataPackage,
  createRequestSignal,
  OfflinePackageError,
} from "../apps/geolibre-desktop/src/lib/offline-data-packager";
import {
  offlineDataPackageProtocolHandler,
  parseOfflineDataPackageTileUrl,
} from "../apps/geolibre-desktop/src/lib/offline-data-package-protocol";
import {
  createMemoryOfflineDataPackageStorage,
  deleteOfflineDataPackage,
  getOfflineDataPackage,
  listOfflineDataPackages,
  offlineDataPackageTileUrl,
  renameOfflineDataPackage,
  setOfflineDataPackageStorageBackend,
  subscribeOfflineDataPackages,
} from "../apps/geolibre-desktop/src/lib/offline-data-package-store";
import {
  clearOfflinePackageMissingTiles,
  evaluateOfflinePackageCoverage,
  getOfflinePackageMissingTileSnapshot,
  readOfflinePackageCoverage,
  recordOfflinePackageMissingTile,
} from "../apps/geolibre-desktop/src/lib/offline-package-coverage";

function makeLayer(
  overrides: Partial<GeoLibreLayer> & { id: string; type: LayerType },
): GeoLibreLayer {
  return {
    name: overrides.name ?? overrides.id,
    source: {},
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...overrides,
  };
}

function fakeResponse(body: BodyInit | null, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, ...init });
}

describe("offline-data-packager, store, protocol, and coverage", () => {
  afterEach(() => {
    setOfflineDataPackageStorageBackend(null);
    clearOfflinePackageMissingTiles();
  });

  it("packages mixed vector, service, raster tile, vector tile, and image layers without credentials", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    setOfflineDataPackageStorageBackend(storage);

    const project: GeoLibreProject = {
      ...createEmptyProject("Field Survey"),
      preferences: {
        ...createEmptyProject().preferences,
        environmentVariables: [
          { key: "SECRET_API_KEY", value: "super-secret-value", enabled: true },
        ],
      },
      layerGroups: [
        { id: "grp-1", name: "Survey Group", collapsed: false, visible: true, opacity: 0.9 },
        { id: "grp-unused", name: "Unused Group", collapsed: false, visible: true, opacity: 1 },
      ],
      layers: [
        makeLayer({
          id: "vec-inline",
          name: "Parcels",
          type: "geojson",
          visible: false,
          opacity: 0.75,
          groupId: "grp-1",
          style: { ...DEFAULT_LAYER_STYLE, fillColor: "#ff00aa", strokeWidth: 3 },
          fieldVisibility: { ssn: "excluded" },
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.4, 37.8] },
                properties: { name: "Inside", ssn: "123-45-6789" },
              },
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [10, 10] },
                properties: { name: "Outside", ssn: "999-99-9999" },
              },
            ],
          },
        }),
        makeLayer({
          id: "vec-remote",
          name: "Remote Hydrants",
          type: "geojson",
          source: {
            type: "geojson",
            url: "https://data.example.com/hydrants.geojson?api_key=leak-me-not",
            requestHeaders: { Authorization: "Bearer secret-header-token" },
          },
          sourcePath: "https://data.example.com/hydrants.geojson?api_key=leak-me-not",
        }),
        makeLayer({
          id: "arcgis-vp",
          name: "ArcGIS Trees",
          type: "geojson",
          source: {
            type: "geojson",
            arcgisQueryUrl:
              "https://services.arcgis.com/org/rest/services/Trees/FeatureServer/0/query?token=arcgis-secret",
            pageSize: 1,
          },
          metadata: { sourceKind: "arcgis-feature-service", viewportLoading: true },
        }),
        makeLayer({
          id: "ogc-trunc",
          name: "OGC Trails",
          type: "geojson",
          source: {
            type: "geojson",
            service: "ogc-features",
            baseUrl: "https://ogc.example.com",
            collectionId: "trails",
          },
          metadata: { sourceKind: "ogc-features", truncated: true },
        }),
        makeLayer({
          id: "xyz-layer",
          name: "Hillshade",
          type: "xyz",
          source: {
            type: "raster",
            tiles: ["https://tiles.example.com/{z}/{x}/{y}.png?token=tile-secret"],
            tileSize: 256,
            minzoom: 0,
            maxzoom: 12,
          },
        }),
        makeLayer({
          id: "vt-layer",
          name: "Buildings MVT",
          type: "vector-tiles",
          source: {
            type: "vector",
            url: "https://vt.example.com/tilejson.json?token=vt-secret",
          },
        }),
        makeLayer({
          id: "img-layer",
          name: "Site Plan",
          type: "image",
          source: {
            type: "image",
            url: "https://img.example.com/site.png?token=img-secret",
            coordinates: [
              [-122.5, 37.9],
              [-122.3, 37.9],
              [-122.3, 37.7],
              [-122.5, 37.7],
            ],
          },
        }),
        makeLayer({
          id: "stream-unsupported",
          name: "Live Telemetry",
          type: "streaming",
        }),
      ],
    };

    const requestedUrls: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("hydrants.geojson")) {
        return fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.42, 37.78] },
                properties: { h: 1 },
              },
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [0, 0] },
                properties: { h: 2 },
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("FeatureServer/0/query")) {
        const parsed = new URL(url);
        const offset = Number(parsed.searchParams.get("resultOffset") ?? "0");
        if (offset === 0) {
          return fakeResponse(
            JSON.stringify({
              type: "FeatureCollection",
              properties: { exceededTransferLimit: true },
              features: [
                {
                  type: "Feature",
                  geometry: { type: "Point", coordinates: [-122.41, 37.81] },
                  properties: { t: 1 },
                },
              ],
            }),
          );
        }
        return fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.43, 37.79] },
                properties: { t: 2 },
              },
            ],
          }),
        );
      }
      if (url.includes("ogc.example.com/collections/trails/items")) {
        if (!url.includes("page=2")) {
          return fakeResponse(
            JSON.stringify({
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  geometry: { type: "Point", coordinates: [-122.4, 37.8] },
                  properties: { trail: "A" },
                },
              ],
              links: [
                { rel: "next", href: "https://ogc.example.com/collections/trails/items?page=2" },
              ],
            }),
          );
        }
        return fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.45, 37.75] },
                properties: { trail: "B" },
              },
            ],
            links: [],
          }),
        );
      }
      if (url.includes("tilejson.json")) {
        return fakeResponse(
          JSON.stringify({
            tiles: ["https://vt.example.com/tiles/{z}/{x}/{y}.pbf?token=vt-secret"],
            minzoom: 0,
            maxzoom: 12,
            vector_layers: [{ id: "buildings" }],
          }),
        );
      }
      if (url.includes("tiles.example.com")) {
        return fakeResponse(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          headers: { "content-type": "image/png" },
        });
      }
      if (url.includes("vt.example.com/tiles/")) {
        return fakeResponse(new Uint8Array([0x1a, 0x05, 0x62, 0x75, 0x69]), {
          headers: { "content-type": "application/x-protobuf" },
        });
      }
      if (url.includes("img.example.com/site.png")) {
        return fakeResponse(new Uint8Array([1, 2, 3, 4]), {
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "Bay Area Offline",
      selectedLayerIds: [
        "vec-inline",
        "vec-remote",
        "arcgis-vp",
        "ogc-trunc",
        "xyz-layer",
        "vt-layer",
        "img-layer",
      ],
      bbox: [-122.5, 37.7, -122.3, 37.9],
      minZoom: 10,
      maxZoom: 10,
      fetchImpl: fetchStub,
      storage,
      now: () => new Date("2026-12-18T12:00:00.000Z"),
    });

    assert.equal(result.summary.name, "Bay Area Offline");
    assert.equal(result.summary.layerCount, 7);
    assert.equal(result.failures.length, 0);
    assert.equal(result.skippedLayers.length, 1);
    assert.equal(result.skippedLayers[0].id, "stream-unsupported");
    assert.ok(result.credentialsRedactedCount > 0, "should report redacted credentials");
    assert.ok(requestedUrls.length > 0);

    // Inspect persisted offline project JSON for zero credentials and full fidelity.
    const stored = await getOfflineDataPackage(result.summary.id);
    assert.ok(stored);
    assert.equal(stored.projectJson.includes("super-secret-value"), false);
    assert.equal(stored.projectJson.includes("leak-me-not"), false);
    assert.equal(stored.projectJson.includes("secret-header-token"), false);
    assert.equal(stored.projectJson.includes("arcgis-secret"), false);
    assert.equal(stored.projectJson.includes("tile-secret"), false);
    assert.equal(stored.projectJson.includes("vt-secret"), false);
    assert.equal(stored.projectJson.includes("img-secret"), false);
    assert.equal(
      stored.projectJson.includes("123-45-6789"),
      false,
      "excluded field must be stripped",
    );

    // Layer names, styles, visibility, opacity, and referenced groups are preserved.
    assert.deepEqual(
      stored.project.layerGroups?.map((g) => g.id),
      ["grp-1"],
    );
    const parcels = stored.project.layers.find((l) => l.id === "vec-inline");
    assert.ok(parcels);
    assert.equal(parcels.name, "Parcels");
    assert.equal(parcels.visible, false);
    assert.equal(parcels.opacity, 0.75);
    assert.equal(parcels.groupId, "grp-1");
    assert.equal(parcels.style.fillColor, "#ff00aa");
    assert.equal(parcels.geojson?.features.length, 1);
    assert.equal(parcels.geojson?.features[0].properties?.name, "Inside");

    const arcgis = stored.project.layers.find((l) => l.id === "arcgis-vp");
    assert.ok(arcgis);
    assert.equal(arcgis.geojson?.features.length, 2);
    assert.equal(arcgis.metadata.viewportLoading, undefined);
    assert.equal(arcgis.source.arcgisQueryUrl, undefined);

    const ogc = stored.project.layers.find((l) => l.id === "ogc-trunc");
    assert.ok(ogc);
    assert.equal(ogc.geojson?.features.length, 2);

    const xyz = stored.project.layers.find((l) => l.id === "xyz-layer");
    assert.ok(xyz);
    assert.equal(xyz.type, "raster");
    assert.deepEqual(xyz.source.tiles, [offlineDataPackageTileUrl(result.summary.id, "xyz-layer")]);
    assert.equal(xyz.source.url, undefined);

    const vt = stored.project.layers.find((l) => l.id === "vt-layer");
    assert.ok(vt);
    assert.equal(vt.type, "vector-tiles");
    assert.deepEqual(vt.source.tiles, [offlineDataPackageTileUrl(result.summary.id, "vt-layer")]);
    assert.equal(vt.source.url, undefined);
    assert.deepEqual(vt.metadata.vectorTileLayers, ["buildings"]);

    const img = stored.project.layers.find((l) => l.id === "img-layer");
    assert.ok(img);
    assert.ok(String(img.source.url).startsWith("data:image/png;base64,"));

    // Verify protocol handler serves cached tiles offline with zero network calls.
    const tileUrl = offlineDataPackageTileUrl(result.summary.id, "xyz-layer")
      .replace("{z}", "10")
      .replace("{x}", "163")
      .replace("{y}", "395");
    const parsed = parseOfflineDataPackageTileUrl(tileUrl);
    assert.deepEqual(parsed, {
      packageId: result.summary.id,
      layerId: "xyz-layer",
      z: 10,
      x: 163,
      y: 395,
    });

    const served = await offlineDataPackageProtocolHandler({ url: tileUrl });
    assert.equal(served.data.byteLength, 4);

    // Tile outside stored coverage returns empty buffer and signals missing tile.
    const missingUrl = offlineDataPackageTileUrl(result.summary.id, "xyz-layer")
      .replace("{z}", "10")
      .replace("{x}", "0")
      .replace("{y}", "0");
    let missedPkg: string | null = null;
    const emptyTile = await offlineDataPackageProtocolHandler({ url: missingUrl }, undefined, {
      onMissingTile: (pkgId) => {
        missedPkg = pkgId;
      },
    });
    assert.equal(emptyTile.data.byteLength, 0);
    assert.equal(missedPkg, result.summary.id);

    // Coverage metadata is attached to the packaged project.
    const coverage = readOfflinePackageCoverage(stored.project.metadata);
    assert.ok(coverage);
    assert.equal(coverage.packageId, result.summary.id);
    assert.deepEqual(coverage.bbox, [-122.5, 37.7, -122.3, 37.9]);
    assert.equal(coverage.minZoom, 10);
    assert.equal(coverage.maxZoom, 10);
  });

  it("reports per-layer download failures and partial tile failures without dropping healthy layers", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Partial Test"),
      layers: [
        makeLayer({
          id: "healthy-vec",
          name: "Healthy Vector",
          type: "geojson",
          geojson: {
            type: "FeatureCollection",
            features: [
              { type: "Feature", geometry: { type: "Point", coordinates: [0, 0] }, properties: {} },
            ],
          },
        }),
        makeLayer({
          id: "broken-remote",
          name: "Broken GeoJSON",
          type: "geojson",
          source: { type: "geojson", url: "https://broken.example.com/missing.geojson" },
        }),
        makeLayer({
          id: "flaky-xyz",
          name: "Flaky Tiles",
          type: "xyz",
          source: { type: "raster", tiles: ["https://flaky.example.com/{z}/{x}/{y}.png"] },
        }),
      ],
    };

    let tileCalls = 0;
    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("missing.geojson")) return new Response("Not Found", { status: 404 });
      tileCalls += 1;
      if (tileCalls % 2 === 0) return new Response("Server Error", { status: 500 });
      return fakeResponse(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "Partial",
      selectedLayerIds: ["healthy-vec", "broken-remote", "flaky-xyz"],
      bbox: [-1, -1, 1, 1],
      minZoom: 1,
      maxZoom: 1,
      fetchImpl: fetchStub,
      storage,
    });

    assert.equal(result.summary.layerCount, 2);
    assert.equal(result.failures.length, 2);
    assert.ok(result.failures.some((f) => f.layerId === "broken-remote"));
    const tileFailure = result.failures.find((f) => f.layerId === "flaky-xyz");
    assert.ok(tileFailure);
    assert.ok((tileFailure.failedTileCount ?? 0) > 0);
  });

  it("supports cancellation without persisting partial state", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Cancel Test"),
      layers: [
        makeLayer({
          id: "vec",
          type: "geojson",
          geojson: { type: "FeatureCollection", features: [] },
        }),
      ],
    };
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project,
          packageName: "Cancelled",
          selectedLayerIds: ["vec"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          signal: controller.signal,
          storage,
        }),
      (err: Error) => err.name === "AbortError",
    );
    assert.equal((await storage.listSummaries()).length, 0);
  });

  it("manages saved packages: list, rename, delete, and change subscriptions", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    setOfflineDataPackageStorageBackend(storage);

    let notifications = 0;
    const unsub = subscribeOfflineDataPackages(() => {
      notifications += 1;
    });

    const project = {
      ...createEmptyProject("Store Test"),
      layers: [
        makeLayer({
          id: "vec",
          type: "geojson",
          geojson: { type: "FeatureCollection", features: [] },
        }),
      ],
    };

    const first = await createOfflineDataPackage({
      project,
      packageName: "Older",
      selectedLayerIds: ["vec"],
      bbox: [0, 0, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      now: () => new Date("2026-12-17T00:00:00.000Z"),
    });
    const second = await createOfflineDataPackage({
      project,
      packageName: "Newer",
      selectedLayerIds: ["vec"],
      bbox: [0, 0, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      now: () => new Date("2026-12-18T00:00:00.000Z"),
    });

    const list = await listOfflineDataPackages();
    assert.deepEqual(
      list.map((s) => s.id),
      [second.summary.id, first.summary.id],
    );

    const renamed = await renameOfflineDataPackage(first.summary.id, "Renamed Older");
    assert.equal(renamed?.name, "Renamed Older");

    await deleteOfflineDataPackage(second.summary.id);
    assert.equal(await getOfflineDataPackage(second.summary.id), null);
    assert.equal((await listOfflineDataPackages()).length, 1);
    assert.ok(notifications >= 4);
    unsub();
  });

  it("evaluates offline package coverage and missing-tile state accurately", () => {
    const coverage = readOfflinePackageCoverage({
      offlinePackage: {
        packageId: "odpkg-1",
        name: "Downtown",
        bbox: [-122.5, 37.7, -122.3, 37.9],
        createdAt: "2026-12-18T00:00:00.000Z",
        minZoom: 10,
        maxZoom: 14,
        layerIds: ["l1"],
      },
    });
    assert.ok(coverage);

    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.6, 37.65, -122.2, 37.95],
        viewportCenter: [-122.4, 37.8],
        viewportZoom: 11,
        coverage,
      }),
      "inside",
    );
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.8, 37.65, -122.4, 37.95],
        viewportCenter: [-122.6, 37.8],
        viewportZoom: 11,
        coverage,
      }),
      "partial",
    );
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.5, 37.7, -122.3, 37.9],
        viewportCenter: [-122.4, 37.8],
        viewportZoom: 8,
        coverage,
      }),
      "partial",
    );
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.5, 37.7, -122.3, 37.9],
        viewportCenter: [-122.4, 37.8],
        viewportZoom: 11,
        coverage,
        missingTileObserved: true,
      }),
      "partial",
    );
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [10, 10, 12, 12],
        viewportCenter: [11, 11],
        viewportZoom: 11,
        coverage,
      }),
      "outside",
    );

    recordOfflinePackageMissingTile("odpkg-1");
    assert.deepEqual(getOfflinePackageMissingTileSnapshot(), { packageId: "odpkg-1", count: 1 });
    clearOfflinePackageMissingTiles("odpkg-1");
    assert.deepEqual(getOfflinePackageMissingTileSnapshot(), { packageId: null, count: 0 });
  });

  it("stores confirmed HTTP 204 empty tiles without triggering missing-coverage signals", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    setOfflineDataPackageStorageBackend(storage);

    const project: GeoLibreProject = {
      ...createEmptyProject("Ocean Tiles"),
      layers: [
        makeLayer({
          id: "vt-ocean",
          name: "Ocean Vector",
          type: "vector-tiles",
          source: { type: "vector", tiles: ["https://ocean.example.com/{z}/{x}/{y}.pbf"] },
        }),
      ],
    };

    const fetchStub: typeof fetch = async () => new Response(null, { status: 204 });

    const result = await createOfflineDataPackage({
      project,
      packageName: "Ocean Pkg",
      selectedLayerIds: ["vt-ocean"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: fetchStub,
      storage,
    });

    assert.equal(result.failures.length, 0);
    const inCoverageUrl = offlineDataPackageTileUrl(result.summary.id, "vt-ocean")
      .replace("{z}", "0")
      .replace("{x}", "0")
      .replace("{y}", "0");
    let missingCalls = 0;
    const emptyInCoverage = await offlineDataPackageProtocolHandler(
      { url: inCoverageUrl },
      undefined,
      {
        onMissingTile: () => {
          missingCalls += 1;
        },
      },
    );
    assert.equal(emptyInCoverage.data.byteLength, 0);
    assert.equal(missingCalls, 0, "HTTP 204 packaged tile must not flag missing coverage");

    // A tile outside stored coverage still triggers onMissingTile.
    const outOfCoverageUrl = offlineDataPackageTileUrl(result.summary.id, "vt-ocean")
      .replace("{z}", "2")
      .replace("{x}", "0")
      .replace("{y}", "0");
    await offlineDataPackageProtocolHandler({ url: outOfCoverageUrl }, undefined, {
      onMissingTile: () => {
        missingCalls += 1;
      },
    });
    assert.equal(missingCalls, 1);
  });

  it("rejects oversized tile plans via countTiles before materializing coordinates", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Huge World"),
      layers: [
        makeLayer({
          id: "global-xyz",
          type: "xyz",
          source: { type: "raster", tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"] },
        }),
      ],
    };

    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project,
          packageName: "Too Big",
          selectedLayerIds: ["global-xyz"],
          bbox: [-180, -85, 180, 85],
          minZoom: 0,
          maxZoom: 16,
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "exceedsTileCap",
    );
  });

  it("chains parent cancellation signal even when AbortSignal.any fallback is used", () => {
    const parent = new AbortController();
    const combined = createRequestSignal(parent.signal, 15_000, false);
    assert.ok(combined.signal);
    assert.equal(combined.signal.aborted, false);
    parent.abort("user-cancelled");
    assert.equal(combined.signal.aborted, true);
    combined.cleanup();
  });
});
