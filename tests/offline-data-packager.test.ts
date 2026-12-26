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
import { Window as HappyDomWindow } from "happy-dom";
import {
  createMemoryOfflineDataPackageStorage,
  deleteOfflineDataPackage,
  getOfflineDataPackage,
  listOfflineDataPackages,
  offlineDataPackageTileUrl,
  offlinePackageTileKey,
  renameOfflineDataPackage,
  setOfflineDataPackageStorageBackend,
  subscribeOfflineDataPackages,
} from "../apps/geolibre-desktop/src/lib/offline-data-package-store";
import { clearTileRequestHeaders, setTileRequestHeaders } from "@geolibre/map/tile-request-headers";
import {
  clearOfflinePackageMissingTiles,
  evaluateOfflinePackageCoverage,
  getOfflinePackageMissingTileSnapshot,
  hasMissingTileInViewport,
  readOfflinePackageCoverage,
  recordOfflinePackageMissingTile,
  recordOfflinePackageTileLoaded,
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

// Complete, valid 1x1 transparent PNG (67 bytes: signature + IHDR + IDAT + IEND).
const VALID_1X1_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);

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
          // What tells GeoLibre to read a layer's arrows again as the map moves.
          metadata: { dynamicalArrows: { dataset: "gfs", variable: "wind_u_10m", slice: {} } },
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
        return fakeResponse(VALID_1X1_PNG_BYTES, {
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
    assert.equal(parcels.metadata.dynamicalArrows, undefined);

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
    assert.equal(result.summary.failedLayers?.length, 1);
    assert.equal(result.summary.failedLayers?.[0].id, "broken-remote");
    assert.equal(result.summary.failedLayers?.[0].code, "layerPackageFailed");
    const storedPartial = await storage.getPackage(result.summary.id);
    const partialCoverage = readOfflinePackageCoverage(storedPartial?.project.metadata);
    assert.equal(partialCoverage?.failedLayers?.length, 1);
    assert.equal(partialCoverage?.failedLayers?.[0].id, "broken-remote");
    assert.equal(partialCoverage?.failedLayers?.[0].code, "layerPackageFailed");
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

    // Fully contained viewport returns "inside"; oversized overlapping viewport returns "partial".
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.45, 37.75, -122.35, 37.85],
        viewportCenter: [-122.4, 37.8],
        viewportZoom: 11,
        coverage,
      }),
      "inside",
    );
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.6, 37.65, -122.2, 37.95],
        viewportCenter: [-122.4, 37.8],
        viewportZoom: 11,
        coverage,
      }),
      "partial",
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
    // Zooming below packaged tile minZoom returns distinct "zoom" status.
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.45, 37.75, -122.35, 37.85],
        viewportCenter: [-122.4, 37.8],
        viewportZoom: 8,
        coverage,
      }),
      "zoom",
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
    // World-copy shifted coordinates (+360 deg) match coverage cleanly.
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [237.55, 37.75, 237.65, 37.85],
        viewportCenter: [237.6, 37.8],
        viewportZoom: 11,
        coverage,
      }),
      "inside",
    );

    // View-scoped + zoom-aware missing-tile tracking:
    const sfTile = { layerId: "xyz", z: 10, x: 163, y: 395 };
    recordOfflinePackageMissingTile("odpkg-1", sfTile);
    const snap = getOfflinePackageMissingTileSnapshot();
    assert.equal(snap.packageId, "odpkg-1");
    assert.equal(snap.count, 1);
    assert.equal(
      hasMissingTileInViewport(snap, "odpkg-1", [-122.5, 37.7, -122.3, 37.9], 10, 14),
      true,
    );
    // Zooming into healthy z11 children excludes the stale z10 parent when maxZoom >= 11.
    assert.equal(
      hasMissingTileInViewport(snap, "odpkg-1", [-122.5, 37.7, -122.3, 37.9], 11, 14),
      false,
    );
    // Overzooming past package maxZoom=10 still reports the missing z10 tile.
    assert.equal(
      hasMissingTileInViewport(snap, "odpkg-1", [-122.5, 37.7, -122.3, 37.9], 12, 10),
      true,
    );
    // Per-source maxZoom: layer A (maxZoom 10) remains relevant at zoom 12 even when
    // package-wide maxZoom is 14 (from layer B).
    const perLayerMeta = new Map([
      ["xyz", { maxZoom: 10, tileSize: 512 }],
      ["raster256", { maxZoom: 14, tileSize: 256 }],
    ]);
    assert.equal(
      hasMissingTileInViewport(snap, "odpkg-1", [-122.5, 37.7, -122.3, 37.9], 12, 14, perLayerMeta),
      true,
    );
    // Hidden/removed layers omitted from perLayerMeta are excluded while keeping their recorded entry.
    assert.equal(
      hasMissingTileInViewport(snap, "odpkg-1", [-122.5, 37.7, -122.3, 37.9], 10, 14, new Map()),
      false,
    );
    // 256px raster source requests z = cameraZoom + 1: missing z13 tile at camera zoom 12 stays relevant.
    const sfTileZ13 = { layerId: "raster256", z: 13, x: 1310, y: 3165 };
    recordOfflinePackageMissingTile("odpkg-1", sfTileZ13);
    assert.equal(
      hasMissingTileInViewport(
        getOfflinePackageMissingTileSnapshot(),
        "odpkg-1",
        [-122.5, 37.7, -122.3, 37.9],
        12,
        14,
        perLayerMeta,
      ),
      true,
    );
    recordOfflinePackageTileLoaded("odpkg-1", sfTileZ13);
    assert.equal(hasMissingTileInViewport(snap, "odpkg-1", [10, 10, 12, 12], 10, 14), false);

    // Loading the tile clears its missing evidence.
    recordOfflinePackageTileLoaded("odpkg-1", sfTile);
    assert.equal(getOfflinePackageMissingTileSnapshot().count, 0);

    // Unscoped missing tile clears on explicit clearOfflinePackageMissingTiles.
    recordOfflinePackageMissingTile("odpkg-1");
    assert.equal(getOfflinePackageMissingTileSnapshot().unscoped, true);
    clearOfflinePackageMissingTiles("odpkg-1");
    assert.deepEqual(getOfflinePackageMissingTileSnapshot(), {
      packageId: null,
      count: 0,
      tiles: [],
      unscoped: false,
    });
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

  it("rejects empty or non-decimal tile coordinate segments in protocol URLs", () => {
    assert.equal(
      parseOfflineDataPackageTileUrl("geolibre-offline-pkg://tile/pkg/layer/0/0/"),
      null,
    );
    assert.equal(
      parseOfflineDataPackageTileUrl("geolibre-offline-pkg://tile/pkg/layer//0/0"),
      null,
    );
    assert.equal(
      parseOfflineDataPackageTileUrl("geolibre-offline-pkg://tile/pkg/layer/1/2/3.5"),
      null,
    );
    assert.deepEqual(
      parseOfflineDataPackageTileUrl("geolibre-offline-pkg://tile/pkg/layer/0/0/0"),
      {
        packageId: "pkg",
        layerId: "layer",
        z: 0,
        x: 0,
        y: 0,
      },
    );
  });

  it("rejects malformed GeoJSON features while preserving explicit null-geometry rows", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("GeoJSON Validation"),
      layers: [
        makeLayer({
          id: "bad-remote",
          name: "Bad Remote",
          type: "geojson",
          source: { type: "geojson", url: "https://example.com/bad.geojson" },
        }),
        makeLayer({
          id: "null-geom",
          name: "Table Rows",
          type: "geojson",
          source: { type: "geojson", url: "https://example.com/table.geojson" },
        }),
      ],
    };

    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("bad.geojson")) {
        return fakeResponse(JSON.stringify({ type: "FeatureCollection", features: [{}] }));
      }
      return fakeResponse(
        JSON.stringify({
          type: "FeatureCollection",
          features: [{ type: "Feature", geometry: null, properties: { id: 1 } }],
        }),
      );
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "Validate GeoJSON",
      selectedLayerIds: ["bad-remote", "null-geom"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: fetchStub,
      storage,
    });

    assert.equal(result.summary.layerCount, 1);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].layerId, "bad-remote");
    assert.equal(result.failures[0].code, "invalidFeatureCollection");
    const stored = await storage.getPackage(result.summary.id);
    assert.equal(stored?.project.layers[0].geojson?.features.length, 1);
    assert.equal(stored?.project.layers[0].geojson?.features[0].geometry, null);
  });

  it("detects ArcGIS and OGC truncation accurately and resolves relative OGC next links", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Feature Pagination"),
      layers: [
        makeLayer({
          id: "arcgis-trunc",
          name: "ArcGIS Truncated",
          type: "geojson",
          source: {
            type: "geojson",
            arcgisQueryUrl: "https://services.arcgis.com/org/FeatureServer/0/query",
            pageSize: 1,
            maxFeatures: 2,
          },
          metadata: { sourceKind: "arcgis-feature-service", viewportLoading: true },
        }),
        makeLayer({
          id: "ogc-rel",
          name: "OGC Relative",
          type: "geojson",
          source: {
            type: "geojson",
            service: "ogc-features",
            baseUrl: "https://ogc.example.com/api",
            collectionId: "roads",
          },
          metadata: { sourceKind: "ogc-features", truncated: true },
        }),
      ],
    };

    const ogcUrls: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("FeatureServer/0/query")) {
        return fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            exceededTransferLimit: true,
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.4, 37.8] },
                properties: { a: 1 },
              },
            ],
          }),
        );
      }
      if (url.includes("ogc.example.com")) {
        ogcUrls.push(url);
        if (!url.includes("offset=1")) {
          return fakeResponse(
            JSON.stringify({
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  geometry: { type: "Point", coordinates: [-122.4, 37.8] },
                  properties: { r: 1 },
                },
              ],
              links: [{ rel: "next", href: "items?offset=1" }],
            }),
          );
        }
        return fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.42, 37.82] },
                properties: { r: 2 },
              },
            ],
            links: [],
          }),
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "",
      defaultPackageName: "Localized Default",
      selectedLayerIds: ["arcgis-trunc", "ogc-rel"],
      bbox: [-122.5, 37.7, -122.3, 37.9],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: fetchStub,
      storage,
    });

    assert.equal(result.summary.name, "Localized Default");
    // ArcGIS hit maxFeatures with exceededTransferLimit still true -> truncated.
    // OGC resolved relative link "items?offset=1" and reached final page with no next link -> NOT truncated!
    assert.equal(result.truncatedLayers.length, 1);
    assert.equal(result.truncatedLayers[0].id, "arcgis-trunc");
    assert.equal(result.summary.truncatedLayerCount, 1);
    assert.ok(ogcUrls.some((u) => u.includes("/api/collections/roads/items?offset=1")));

    const stored = await storage.getPackage(result.summary.id);
    const coverage = readOfflinePackageCoverage(stored?.project.metadata);
    assert.equal(coverage?.truncatedLayers?.length, 1);
    assert.equal(coverage?.truncatedLayers?.[0].id, "arcgis-trunc");
  });

  it("strips metadata.embeddedGeoJSON from packaged layers", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Embedded Strip"),
      layers: [
        makeLayer({
          id: "vec",
          name: "Vec",
          type: "geojson",
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.4, 37.8] },
                properties: { keep: "yes" },
              },
            ],
          },
          metadata: {
            embeddedGeoJSON: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  geometry: { type: "Point", coordinates: [10, 10] },
                  properties: { secretOutside: "DO_NOT_LEAK" },
                },
              ],
            },
          },
        }),
      ],
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "Clean Metadata",
      selectedLayerIds: ["vec"],
      bbox: [-122.5, 37.7, -122.3, 37.9],
      minZoom: 0,
      maxZoom: 0,
      storage,
    });

    const stored = await storage.getPackage(result.summary.id);
    assert.ok(stored);
    assert.equal(stored.projectJson.includes("DO_NOT_LEAK"), false);
    assert.equal(stored.project.layers[0].metadata.embeddedGeoJSON, undefined);
  });

  it("rejects WMS HTTP 200 XML ServiceException documents while keeping valid PNGs and HTTP 204", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("WMS Validation"),
      layers: [
        makeLayer({
          id: "wms-bad",
          name: "WMS Bad",
          type: "wms",
          source: {
            type: "raster",
            tiles: ["https://wms.example.com/ows?SERVICE=WMS&BBOX={bbox-epsg-3857}"],
          },
        }),
        makeLayer({
          id: "wms-good",
          name: "WMS Good",
          type: "wms",
          source: {
            type: "raster",
            tiles: ["https://wms-ok.example.com/ows?SERVICE=WMS&BBOX={bbox-epsg-3857}"],
          },
        }),
      ],
    };

    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("wms.example.com")) {
        return fakeResponse(
          '<?xml version="1.0"?><ServiceExceptionReport><ServiceException>LayerNotDefined</ServiceException></ServiceExceptionReport>',
          { headers: { "content-type": "application/vnd.ogc.se_xml" } },
        );
      }
      return fakeResponse(VALID_1X1_PNG_BYTES, { headers: { "content-type": "image/png" } });
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "WMS Test",
      selectedLayerIds: ["wms-bad", "wms-good"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: fetchStub,
      storage,
    });

    assert.equal(result.summary.layerCount, 1);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].layerId, "wms-bad");
    assert.equal(result.failures[0].code, "invalidWmsTile");
  });

  it("distinguishes missing tiles from confirmed-empty tiles when repackaging an offline package layer", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    // Source package contains tile 1/0/0 as confirmed empty, and omits 1/1/0, 1/0/1, 1/1/1.
    await storage.savePackage(
      {
        id: "src-pkg",
        name: "Source",
        projectName: "Source",
        createdAt: "2026-12-18T00:00:00.000Z",
        bbox: [-180, -85, 180, 85],
        areaKm2: 1,
        minZoom: 1,
        maxZoom: 1,
        layerCount: 1,
        totalTiles: 1,
        failedTileCount: 0,
        totalBytes: 100,
        layers: [],
        skippedLayers: [],
        credentialsRedactedCount: 0,
      },
      JSON.stringify(createEmptyProject("Source")),
      [
        {
          key: offlinePackageTileKey("src-pkg", "src-layer", 1, 0, 0),
          packageId: "src-pkg",
          layerId: "src-layer",
          z: 1,
          x: 0,
          y: 0,
          data: new ArrayBuffer(0),
          bytes: 0,
          empty: true,
        },
      ],
    );

    const project: GeoLibreProject = {
      ...createEmptyProject("Repackage"),
      layers: [
        makeLayer({
          id: "repack",
          name: "Repackaged Tiles",
          type: "raster",
          source: {
            type: "raster",
            tiles: [offlineDataPackageTileUrl("src-pkg", "src-layer")],
          },
        }),
      ],
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "Repackaged",
      selectedLayerIds: ["repack"],
      bbox: [-10, -10, 10, 10],
      minZoom: 1,
      maxZoom: 1,
      storage,
    });

    // 1 confirmed-empty tile succeeded; 3 absent tiles reported as failures.
    assert.equal(result.summary.layerCount, 1);
    assert.equal(result.summary.totalTiles, 1);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].failedTileCount, 3);
    assert.equal(result.failures[0].code, "tileMissingInSourcePackage");
  });

  it("validates TileJSON zoom bounds and rejects inverted ranges cleanly", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Bad TileJSON"),
      layers: [
        makeLayer({
          id: "vt-bad",
          name: "Bad TileJSON Layer",
          type: "vector-tiles",
          source: { type: "vector", url: "https://vt.example.com/bad-tilejson.json" },
        }),
      ],
    };

    const fetchStub: typeof fetch = async () =>
      fakeResponse(
        JSON.stringify({
          tiles: ["https://vt.example.com/{z}/{x}/{y}.pbf"],
          minzoom: 12,
          maxzoom: 4,
        }),
      );

    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project,
          packageName: "Bad TJ",
          selectedLayerIds: ["vt-bad"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 10,
          fetchImpl: fetchStub,
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "invalidSourceZoomRange",
    );
  });

  it("decodes WFS GML fallback responses cleanly", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("WFS GML"),
      layers: [
        makeLayer({
          id: "wfs-gml",
          name: "WFS GML Layer",
          type: "geojson",
          source: {
            type: "geojson",
            service: "wfs",
            url: "https://wfs.example.com/ows?service=WFS&request=GetFeature&typeName=test:pts",
          },
          metadata: { sourceKind: "wfs" },
        }),
      ],
    };

    const gml = `<?xml version="1.0" encoding="UTF-8"?>
<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:test="http://example.com/test">
  <wfs:member>
    <test:pts gml:id="pts.1">
      <test:name>Spring</test:name>
      <test:geom>
        <gml:Point srsName="CRS:84"><gml:pos>-122.4 37.8</gml:pos></gml:Point>
      </test:geom>
    </test:pts>
  </wfs:member>
</wfs:FeatureCollection>`;

    const fetchStub: typeof fetch = async () =>
      fakeResponse(gml, { headers: { "content-type": "application/gml+xml" } });

    const prevDomParser = globalThis.DOMParser;
    const win = new HappyDomWindow();
    globalThis.DOMParser = win.DOMParser as unknown as typeof DOMParser;
    try {
      const result = await createOfflineDataPackage({
        project,
        packageName: "WFS GML Pkg",
        selectedLayerIds: ["wfs-gml"],
        bbox: [-122.5, 37.7, -122.3, 37.9],
        minZoom: 0,
        maxZoom: 0,
        fetchImpl: fetchStub,
        storage,
      });

      assert.equal(result.failures.length, 0);
      assert.equal(result.summary.layerCount, 1);
      const stored = await storage.getPackage(result.summary.id);
      assert.equal(stored?.project.layers[0].geojson?.features.length, 1);
    } finally {
      globalThis.DOMParser = prevDomParser;
      await win.happyDOM.close();
    }
  });

  it("rejects wrapped antimeridian bboxes and enforces incremental maxBytes cap", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Caps Test"),
      layers: [
        makeLayer({
          id: "xyz",
          type: "xyz",
          source: { type: "raster", tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"] },
        }),
      ],
    };

    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project,
          packageName: "Antimeridian",
          selectedLayerIds: ["xyz"],
          bbox: [170, -10, -170, 10],
          minZoom: 0,
          maxZoom: 0,
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "invalidBbox",
    );

    const fetchStub: typeof fetch = async () =>
      fakeResponse(new Uint8Array(1024), { headers: { "content-type": "image/png" } });

    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project,
          packageName: "Too Many Bytes",
          selectedLayerIds: ["xyz"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          maxBytes: 512,
          fetchImpl: fetchStub,
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "exceedsByteCap",
    );
    assert.equal((await storage.listSummaries()).length, 0);
  });

  it("aborts memory storage savePackage when signal is already aborted", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        storage.savePackage(
          {
            id: "aborted-save",
            name: "Aborted",
            projectName: "Aborted",
            createdAt: "2026-12-18T00:00:00.000Z",
            bbox: [0, 0, 1, 1],
            areaKm2: 1,
            minZoom: 0,
            maxZoom: 0,
            layerCount: 0,
            totalTiles: 0,
            failedTileCount: 0,
            totalBytes: 0,
            layers: [],
            skippedLayers: [],
            credentialsRedactedCount: 0,
          },
          "{}",
          [],
          controller.signal,
        ),
      (err: Error) => err.name === "AbortError",
    );
    assert.equal((await storage.listSummaries()).length, 0);
  });

  it("rejects internal protocol schemes advertised by remote TileJSON documents", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Untrusted TileJSON"),
      layers: [
        makeLayer({
          id: "vt-evil",
          name: "Untrusted VT",
          type: "vector-tiles",
          source: { type: "vector", url: "https://untrusted.example.com/tilejson.json" },
        }),
      ],
    };

    const fetchStub: typeof fetch = async () =>
      fakeResponse(
        JSON.stringify({
          tiles: ["geolibre-offline-pkg://tile/other-pkg/other-layer/{z}/{x}/{y}"],
          minzoom: 0,
          maxzoom: 4,
        }),
      );

    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project,
          packageName: "Evil TileJSON",
          selectedLayerIds: ["vt-evil"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          fetchImpl: fetchStub,
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "noTileTemplate",
    );
  });

  it("unwraps dev-proxy geolibre-web-wms URLs and verifies WMS image decoding via createImageBitmap", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const proxyInner =
      "/__geolibre_wms_proxy?url=https%3A%2F%2Fwms.example.com%2Fows&BBOX={bbox-epsg-3857}";
    const wrapped = `geolibre-web-wms://tile?url=${encodeURIComponent(proxyInner).replaceAll(
      encodeURIComponent("{bbox-epsg-3857}"),
      "{bbox-epsg-3857}",
    )}`;
    const project: GeoLibreProject = {
      ...createEmptyProject("Web WMS Proxy"),
      layers: [
        makeLayer({
          id: "wms-proxy",
          name: "Web WMS Proxy",
          type: "wms",
          source: { type: "raster", tiles: [wrapped] },
        }),
      ],
    };

    const fetchedUrls: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      return fakeResponse(VALID_1X1_PNG_BYTES, { headers: { "content-type": "image/png" } });
    };

    // First verify corrupt image decode rejection when createImageBitmap rejects.
    const prevDecode = globalThis.createImageBitmap;
    (globalThis as unknown as { createImageBitmap: typeof createImageBitmap }).createImageBitmap =
      async () => {
        throw new Error("The image could not be decoded.");
      };
    try {
      await assert.rejects(
        () =>
          createOfflineDataPackage({
            project,
            packageName: "Corrupt WMS",
            selectedLayerIds: ["wms-proxy"],
            bbox: [-1, -1, 1, 1],
            minZoom: 0,
            maxZoom: 0,
            fetchImpl: fetchStub,
            storage,
          }),
        (err: unknown) => err instanceof OfflinePackageError && err.code === "invalidWmsTile",
      );
      assert.ok(fetchedUrls[0]?.startsWith("/__geolibre_wms_proxy?"));
    } finally {
      (
        globalThis as unknown as { createImageBitmap?: typeof createImageBitmap }
      ).createImageBitmap = prevDecode;
    }

    // Exercise successful decode path explicitly via createImageBitmap.
    let decodedCount = 0;
    (globalThis as unknown as { createImageBitmap: typeof createImageBitmap }).createImageBitmap =
      async () => {
        decodedCount += 1;
        return { width: 1, height: 1, close: () => {} } as ImageBitmap;
      };
    try {
      const result = await createOfflineDataPackage({
        project,
        packageName: "Good Proxy WMS",
        selectedLayerIds: ["wms-proxy"],
        bbox: [-1, -1, 1, 1],
        minZoom: 0,
        maxZoom: 0,
        fetchImpl: fetchStub,
        storage,
      });
      assert.equal(result.failures.length, 0);
      assert.equal(result.summary.totalTiles, 1);
      assert.equal(decodedCount, 1);
    } finally {
      (
        globalThis as unknown as { createImageBitmap?: typeof createImageBitmap }
      ).createImageBitmap = prevDecode;
    }
  });

  it("marks OGC layer truncated when a cross-origin JSON next continuation link is rejected and preserves truncation on repackaging", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Cross-Origin Next"),
      layers: [
        makeLayer({
          id: "ogc-xorigin",
          name: "OGC Cross Origin",
          type: "geojson",
          source: {
            type: "geojson",
            service: "ogc-features",
            baseUrl: "https://ogc.example.com/api",
            collectionId: "sites",
          },
          metadata: { sourceKind: "ogc-features", truncated: true },
        }),
      ],
    };

    const requestedOgcUrls: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedOgcUrls.push(url);
      return fakeResponse(
        JSON.stringify({
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [-122.4, 37.8] },
              properties: { s: 1 },
            },
          ],
          links: [
            {
              rel: "next",
              type: "application/geo+json",
              href: "https://other-host.example.org/collections/sites/items?offset=1",
            },
          ],
        }),
      );
    };

    const first = await createOfflineDataPackage({
      project,
      packageName: "First OGC Pkg",
      selectedLayerIds: ["ogc-xorigin"],
      bbox: [-122.5, 37.7, -122.3, 37.9],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: fetchStub,
      storage,
    });

    assert.equal(requestedOgcUrls.length, 1);
    assert.equal(
      requestedOgcUrls.some((u) => u.includes("other-host.example.org")),
      false,
    );
    assert.equal(first.truncatedLayers.length, 1);
    assert.equal(first.truncatedLayers[0].id, "ogc-xorigin");
    assert.equal(first.summary.truncatedLayerCount, 1);

    // Repackaging the opened truncated package carries its truncation metadata forward.
    const repackaged = await createOfflineDataPackage({
      project: first.project,
      packageName: "Repackaged Truncated",
      selectedLayerIds: ["ogc-xorigin"],
      bbox: [-122.5, 37.7, -122.3, 37.9],
      minZoom: 0,
      maxZoom: 0,
      storage,
    });
    assert.equal(repackaged.truncatedLayers.length, 1);
    assert.equal(repackaged.summary.truncatedLayerCount, 1);
    const repackagedCoverage = readOfflinePackageCoverage(repackaged.project.metadata);
    assert.equal(repackagedCoverage?.truncatedLayers?.length, 1);
  });

  it("never persists raw provider error diagnostics or secrets in durable failedLayers metadata", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Provider Secret"),
      layers: [
        makeLayer({
          id: "ok-vec",
          name: "OK Vector",
          type: "geojson",
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.4, 37.8] },
                properties: {},
              },
            ],
          },
        }),
        makeLayer({
          id: "secret-arcgis",
          name: "Secret ArcGIS",
          type: "geojson",
          source: {
            type: "geojson",
            arcgisQueryUrl: "https://services.arcgis.com/org/FeatureServer/0/query?token=TOPSECRET",
          },
          metadata: { sourceKind: "arcgis-feature-service", viewportLoading: true },
        }),
      ],
    };

    const fetchStub: typeof fetch = async () =>
      fakeResponse(
        JSON.stringify({
          error: {
            message:
              "Invalid token for https://services.arcgis.com/org/FeatureServer/0/query?token=TOPSECRET_LEAK",
          },
        }),
      );

    const result = await createOfflineDataPackage({
      project,
      packageName: "Safe Errors",
      selectedLayerIds: ["ok-vec", "secret-arcgis"],
      bbox: [-122.5, 37.7, -122.3, 37.9],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: fetchStub,
      storage,
    });

    assert.equal(result.summary.failedLayers?.length, 1);
    assert.equal(result.summary.failedLayers?.[0].code, "layerPackageFailed");
    assert.equal(JSON.stringify(result.summary).includes("TOPSECRET_LEAK"), false);
    const stored = await storage.getPackage(result.summary.id);
    assert.ok(stored);
    assert.equal(stored.projectJson.includes("TOPSECRET_LEAK"), false);
  });

  it("retries transient invalid WMS responses once with cache reload while not retrying permanent exceptions", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("WMS Retry"),
      layers: [
        makeLayer({
          id: "wms-transient",
          name: "WMS Transient",
          type: "wms",
          source: {
            type: "raster",
            tiles: ["https://wms-retry.example.com/ows?SERVICE=WMS&BBOX={bbox-epsg-3857}"],
          },
        }),
      ],
    };

    const cacheModesSeen: Array<RequestCache | undefined> = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      cacheModesSeen.push(init?.cache);
      if (cacheModesSeen.length === 1) {
        return fakeResponse("<html>503 temporary proxy glitch</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      return fakeResponse(VALID_1X1_PNG_BYTES, { headers: { "content-type": "image/png" } });
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "WMS Recovered",
      selectedLayerIds: ["wms-transient"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: fetchStub,
      storage,
    });

    assert.equal(result.failures.length, 0);
    assert.equal(result.summary.totalTiles, 1);
    assert.deepEqual(cacheModesSeen, ["no-cache", "reload"]);
  });

  it("flags truncation and preserves acquired footprint when repackaging a clipped vector layer with a larger bbox", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Clipped Source"),
      layers: [
        makeLayer({
          id: "vec",
          name: "Parcels",
          type: "geojson",
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.4, 37.8] },
                properties: { id: 1 },
              },
            ],
          },
        }),
      ],
    };

    const first = await createOfflineDataPackage({
      project,
      packageName: "Small Box",
      selectedLayerIds: ["vec"],
      bbox: [-122.5, 37.7, -122.3, 37.9],
      minZoom: 0,
      maxZoom: 0,
      storage,
    });
    assert.equal(first.truncatedLayers.length, 0);

    // Repackage with a larger bbox extending beyond the previously acquired box.
    const expanded = await createOfflineDataPackage({
      project: first.project,
      packageName: "Expanded Box",
      selectedLayerIds: ["vec"],
      bbox: [-123.0, 37.0, -122.0, 38.5],
      minZoom: 0,
      maxZoom: 0,
      storage,
    });
    assert.equal(expanded.truncatedLayers.length, 1);
    assert.equal(expanded.summary.truncatedLayerCount, 1);
    assert.deepEqual(
      expanded.project.layers[0].metadata.offlinePackageBbox,
      [-122.5, 37.7, -122.3, 37.9],
    );
  });

  it("rejects oversized remote responses via Content-Length before reading body", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Huge Remote"),
      layers: [
        makeLayer({
          id: "huge-gj",
          name: "Huge GeoJSON",
          type: "geojson",
          source: { type: "geojson", url: "https://example.com/huge.geojson" },
        }),
      ],
    };

    let bodyRead = false;
    const fetchStub: typeof fetch = async () =>
      ({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "content-length": "999999" }),
        body: {
          cancel: async () => {},
        },
        json: async () => {
          bodyRead = true;
          return { type: "FeatureCollection", features: [] };
        },
      }) as unknown as Response;

    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project,
          packageName: "Huge",
          selectedLayerIds: ["huge-gj"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          maxBytes: 1024,
          fetchImpl: fetchStub,
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "exceedsByteCap",
    );
    assert.equal(bodyRead, false);
  });

  it("keeps explicit source tile scheme ahead of TileJSON scheme", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Scheme Precedence"),
      layers: [
        makeLayer({
          id: "vt-tms",
          name: "Explicit TMS",
          type: "vector-tiles",
          source: {
            type: "vector",
            url: "https://vt.example.com/tilejson.json",
            scheme: "tms",
          },
        }),
      ],
    };

    const tileUrls: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("tilejson.json")) {
        return fakeResponse(
          JSON.stringify({
            tiles: ["https://vt.example.com/tiles/{z}/{x}/{y}.pbf"],
            scheme: "xyz",
            minzoom: 0,
            maxzoom: 4,
          }),
        );
      }
      tileUrls.push(url);
      return fakeResponse(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "application/x-protobuf" },
      });
    };

    await createOfflineDataPackage({
      project,
      packageName: "TMS Wins",
      selectedLayerIds: ["vt-tms"],
      // Tile (z=2, x=1, y=1) in XYZ is flipped to row y=2 in TMS.
      bbox: [-80, 10, -70, 20],
      minZoom: 2,
      maxZoom: 2,
      fetchImpl: fetchStub,
      storage,
    });

    assert.deepEqual(tileUrls, ["https://vt.example.com/tiles/2/1/2.pbf"]);
  });

  it("rejects empty HTTP 200 WMS responses, invalid remote image overlays, and mixed {y}/{-y} templates without aborting healthy layers", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    const project: GeoLibreProject = {
      ...createEmptyProject("Mixed Validation"),
      primaryRenderer: "mapbox",
      overviewMap: {
        visible: true,
        collapsed: false,
        position: "bottom-right",
        width: 200,
        height: 150,
        zoomOffset: -4,
        datasetMode: "same",
        layerIds: [],
        basemapStyleUrl: "https://styles.example.com/style.json?access_token=OVERVIEW_SECRET",
      },
      layers: [
        makeLayer({
          id: "good-xyz",
          name: "Good XYZ",
          type: "xyz",
          source: { type: "raster", tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"] },
        }),
        makeLayer({
          id: "empty-wms",
          name: "Empty HTTP 200 WMS",
          type: "wms",
          source: {
            type: "raster",
            tiles: ["https://empty-wms.example.com/ows?BBOX={bbox-epsg-3857}"],
          },
        }),
        makeLayer({
          id: "html-overlay",
          name: "HTML Login Overlay",
          type: "image",
          source: {
            type: "image",
            url: "https://auth.example.com/login.png",
            coordinates: [
              [-1, 1],
              [1, 1],
              [1, -1],
              [-1, -1],
            ],
          },
        }),
        makeLayer({
          id: "bad-template",
          name: "Mixed Row Template",
          type: "vector-tiles",
          source: { type: "vector", url: "https://bad.example.com/tilejson.json" },
        }),
      ],
    };

    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("bad.example.com/tilejson.json")) {
        return fakeResponse(
          JSON.stringify({ tiles: ["https://bad.example.com/{z}/{x}/{y}/{-y}.pbf"] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("empty-wms.example.com")) {
        return new Response(new Uint8Array(0), { status: 200 });
      }
      if (url.includes("auth.example.com")) {
        return fakeResponse("<html><body>Sign in</body></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      return fakeResponse(VALID_1X1_PNG_BYTES, {
        headers: { "content-type": "image/png" },
      });
    };

    const result = await createOfflineDataPackage({
      project,
      packageName: "Resilient Pkg",
      selectedLayerIds: ["good-xyz", "empty-wms", "html-overlay", "bad-template"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: fetchStub,
      storage,
    });

    // Healthy XYZ layer packaged; packaged tile project routes to MapLibre renderer and redacts overviewMap secret.
    assert.equal(result.summary.layerCount, 1);
    assert.equal(result.project.primaryRenderer, "maplibre");
    const stored = await storage.getPackage(result.summary.id);
    assert.ok(stored);
    assert.equal(stored.projectJson.includes("OVERVIEW_SECRET"), false);

    // All three invalid layers reported cleanly with structured error codes.
    const byId = new Map(result.failures.map((f) => [f.layerId, f]));
    assert.equal(byId.get("empty-wms")?.code, "invalidWmsTile");
    assert.equal(byId.get("html-overlay")?.code, "invalidImageOverlay");
    assert.equal(byId.get("bad-template")?.code, "invalidTileTemplate");
  });

  it("enforces streaming byte budget without Content-Length, final stored size cap, and forwards registered WMS request headers", async () => {
    const storage = createMemoryOfflineDataPackageStorage();
    // 1. Streaming response without Content-Length exceeding maxBytes fails mid-stream.
    const streamProject: GeoLibreProject = {
      ...createEmptyProject("Stream Cap"),
      layers: [
        makeLayer({
          id: "stream-xyz",
          type: "xyz",
          source: { type: "raster", tiles: ["https://stream.example.com/{z}/{x}/{y}.png"] },
        }),
      ],
    };
    let pulledChunks = 0;
    let streamCancelled = false;
    const streamFetch: typeof fetch = async () => {
      const chunks = [new Uint8Array(300), new Uint8Array(300), new Uint8Array(300)];
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (pulledChunks < chunks.length) {
              controller.enqueue(chunks[pulledChunks]);
              pulledChunks += 1;
            } else {
              controller.close();
            }
          },
          cancel() {
            streamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: 200 });
    };
    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project: streamProject,
          packageName: "Stream Over Cap",
          selectedLayerIds: ["stream-xyz"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          maxBytes: 500,
          fetchImpl: streamFetch,
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "exceedsByteCap",
    );
    assert.equal(pulledChunks, 2);
    assert.equal(streamCancelled, true);

    // 2. Final stored projectJson + tiles exceeding maxBytes rejects before saving.
    const tinyCapProject: GeoLibreProject = {
      ...createEmptyProject("Final Size Cap"),
      layers: [
        makeLayer({
          id: "vec",
          type: "geojson",
          geojson: { type: "FeatureCollection", features: [] },
        }),
      ],
    };
    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project: tinyCapProject,
          packageName: "Final Over Cap",
          selectedLayerIds: ["vec"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          maxBytes: 100,
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "exceedsByteCap",
    );
    assert.equal((await storage.listSummaries()).length, 0);

    // 3. Registered tile request headers are sent on wrapped web WMS fetches and stripped from package JSON.
    const wmsOrigin = "https://auth-wms.example.com/ows";
    setTileRequestHeaders("auth-wms-test", ["https://auth-wms.example.com/"], {
      Authorization: "Bearer WMS_HEADER_TOKEN",
    });
    try {
      const seenHeaders: Array<HeadersInit | undefined> = [];
      const wrapped =
        `geolibre-web-wms://tile?url=${encodeURIComponent(`${wmsOrigin}?BBOX=`)} {bbox-epsg-3857}`.replace(
          " ",
          "",
        );
      const wmsProject: GeoLibreProject = {
        ...createEmptyProject("Auth WMS"),
        layers: [
          makeLayer({
            id: "auth-wms",
            type: "wms",
            source: { type: "raster", tiles: [wrapped] },
          }),
        ],
      };
      const wmsResult = await createOfflineDataPackage({
        project: wmsProject,
        packageName: "Auth WMS Pkg",
        selectedLayerIds: ["auth-wms"],
        bbox: [-1, -1, 1, 1],
        minZoom: 0,
        maxZoom: 0,
        fetchImpl: async (_input, init) => {
          seenHeaders.push(init?.headers);
          return fakeResponse(VALID_1X1_PNG_BYTES, { headers: { "content-type": "image/png" } });
        },
        storage,
      });
      assert.equal(wmsResult.failures.length, 0);
      assert.equal(
        (seenHeaders[0] as Record<string, string> | undefined)?.Authorization,
        "Bearer WMS_HEADER_TOKEN",
      );
      const storedWms = await storage.getPackage(wmsResult.summary.id);
      assert.equal(storedWms?.projectJson.includes("WMS_HEADER_TOKEN"), false);
    } finally {
      clearTileRequestHeaders("auth-wms-test");
    }

    // 4. Non-OK WFS XML ServiceException surfaces HTTP status instead of invalidFeatureCollection.
    const wfsErrProject: GeoLibreProject = {
      ...createEmptyProject("WFS Error"),
      layers: [
        makeLayer({
          id: "wfs-err",
          type: "geojson",
          source: {
            type: "geojson",
            service: "wfs",
            url: "https://wfs.example.com/ows?service=WFS&request=GetFeature",
          },
          metadata: { sourceKind: "wfs" },
        }),
      ],
    };
    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project: wfsErrProject,
          packageName: "WFS 500",
          selectedLayerIds: ["wfs-err"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          fetchImpl: async () =>
            new Response("<ExceptionReport>Internal error</ExceptionReport>", {
              status: 500,
              statusText: "Internal Server Error",
            }),
          storage,
        }),
      (err: unknown) =>
        err instanceof OfflinePackageError &&
        err.code === "noLayersPackaged" &&
        String(err.params?.reason ?? "").includes("HTTP 500"),
    );
  });

  it("redacts descriptiveMetadata link credentials, withholds headers on remote HTTP, validates zooms/geometry, and enforces paged budgets", async () => {
    const storage = createMemoryOfflineDataPackageStorage();

    // 1. CWE-312: URL credentials inside descriptiveMetadata.links are stripped while labels stay intact.
    const metaProject: GeoLibreProject = {
      ...createEmptyProject("Descriptive Meta"),
      layers: [
        makeLayer({
          id: "meta-vec",
          name: "Catalog Layer",
          type: "geojson",
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [0, 0] },
                properties: { id: 1 },
              },
            ],
          },
          descriptiveMetadata: {
            title: "Hydrology Catalog",
            license: "CC-BY-4.0",
            links: [
              {
                href: "https://alice:topsecret@catalog.example.com/item?api_key=DESC_SECRET&layer=1",
                rel: "related",
                title: "Upstream Catalog",
              },
            ],
          },
        }),
      ],
    };
    const metaResult = await createOfflineDataPackage({
      project: metaProject,
      packageName: "Meta Redacted",
      selectedLayerIds: ["meta-vec"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      storage,
    });
    const storedMeta = await storage.getPackage(metaResult.summary.id);
    assert.ok(storedMeta);
    assert.equal(storedMeta.projectJson.includes("topsecret"), false);
    assert.equal(storedMeta.projectJson.includes("DESC_SECRET"), false);
    assert.equal(storedMeta.project.layers[0].descriptiveMetadata?.title, "Hydrology Catalog");
    assert.equal(
      storedMeta.project.layers[0].descriptiveMetadata?.links?.[0]?.title,
      "Upstream Catalog",
    );
    assert.equal(storedMeta.project.layers[0].descriptiveMetadata?.links?.[0]?.rel, "related");
    assert.ok(metaResult.credentialsRedactedCount >= 1);

    // 2. CWE-319: registered tile headers are withheld from remote plaintext http:// URLs.
    setTileRequestHeaders("http-plain-test", ["http://plain.example.com/"], {
      Authorization: "Bearer PLAINTEXT_SECRET",
    });
    try {
      const seenHeaders: Array<HeadersInit | undefined> = [];
      const httpProject: GeoLibreProject = {
        ...createEmptyProject("Plain HTTP"),
        layers: [
          makeLayer({
            id: "http-xyz",
            type: "xyz",
            source: { type: "raster", tiles: ["http://plain.example.com/{z}/{x}/{y}.png"] },
          }),
        ],
      };
      await createOfflineDataPackage({
        project: httpProject,
        packageName: "Plain HTTP Pkg",
        selectedLayerIds: ["http-xyz"],
        bbox: [-1, -1, 1, 1],
        minZoom: 0,
        maxZoom: 0,
        fetchImpl: async (_input, init) => {
          seenHeaders.push(init?.headers);
          return fakeResponse(VALID_1X1_PNG_BYTES, { headers: { "content-type": "image/png" } });
        },
        storage,
      });
      assert.equal(seenHeaders[0], undefined);
    } finally {
      clearTileRequestHeaders("http-plain-test");
    }

    // 3. Invalid requested zooms reject before tile planning.
    const xyzProject: GeoLibreProject = {
      ...createEmptyProject("Zoom Validation"),
      layers: [
        makeLayer({
          id: "z-xyz",
          type: "xyz",
          source: { type: "raster", tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"] },
        }),
      ],
    };
    for (const [minZ, maxZ] of [
      [0, Number.NaN],
      [1.5, 2],
      [5, 2],
      [-1, 2],
    ]) {
      await assert.rejects(
        () =>
          createOfflineDataPackage({
            project: xyzProject,
            packageName: "Bad Zoom",
            selectedLayerIds: ["z-xyz"],
            bbox: [-1, -1, 1, 1],
            minZoom: minZ,
            maxZoom: maxZ,
            storage,
          }),
        (err: unknown) => err instanceof OfflinePackageError && err.code === "invalidZoomRange",
      );
    }

    // 4. ArcGIS resets pre-existing resultOffset=1000 to 0 on first page and respects paged byte budget.
    const seenArcGisOffsets: string[] = [];
    const arcProject: GeoLibreProject = {
      ...createEmptyProject("ArcGIS Offset"),
      layers: [
        makeLayer({
          id: "arc-layer",
          type: "geojson",
          source: {
            type: "geojson",
            arcgisQueryUrl:
              "https://services.example.com/FeatureServer/0/query?where=status%3D1&resultOffset=1000",
          },
          metadata: { sourceKind: "arcgis-feature-service", viewportLoading: true },
        }),
      ],
    };
    const arcRes = await createOfflineDataPackage({
      project: arcProject,
      packageName: "Arc Offset Reset",
      selectedLayerIds: ["arc-layer"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        seenArcGisOffsets.push(url.searchParams.get("resultOffset") ?? "");
        assert.equal(url.searchParams.get("where"), "status=1");
        return fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [0, 0] },
                properties: { ok: true },
              },
            ],
          }),
        );
      },
      storage,
    });
    assert.deepEqual(seenArcGisOffsets, ["0"]);
    assert.equal(arcRes.truncatedLayers.length, 0);

    // 5. OGC numberMatched > downloaded count flags truncated even with no next link; matching count stays clean.
    const ogcProject: GeoLibreProject = {
      ...createEmptyProject("OGC Matched"),
      layers: [
        makeLayer({
          id: "ogc-cap",
          type: "geojson",
          source: {
            type: "geojson",
            service: "ogc-features",
            url: "https://ogc.example.com/collections/c/items",
          },
          metadata: { sourceKind: "ogc-api-features" },
        }),
      ],
    };
    const ogcCapped = await createOfflineDataPackage({
      project: ogcProject,
      packageName: "OGC Capped",
      selectedLayerIds: ["ogc-cap"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: async () =>
        fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            numberMatched: 5,
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [0, 0] },
                properties: { id: 1 },
              },
            ],
          }),
        ),
      storage,
    });
    assert.equal(ogcCapped.truncatedLayers.length, 1);

    const ogcComplete = await createOfflineDataPackage({
      project: ogcProject,
      packageName: "OGC Complete",
      selectedLayerIds: ["ogc-cap"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: async () =>
        fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            numberMatched: 1,
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [0, 0] },
                properties: { id: 1 },
              },
            ],
          }),
        ),
      storage,
    });
    assert.equal(ogcComplete.truncatedLayers.length, 0);

    // 6. Paged OGC retention enforces maxBytes across pages before fetching a third page.
    let ogcPagesFetched = 0;
    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project: ogcProject,
          packageName: "OGC Paged Cap",
          selectedLayerIds: ["ogc-cap"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          maxBytes: 1200,
          fetchImpl: async () => {
            ogcPagesFetched += 1;
            const payload = {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  geometry: { type: "Point", coordinates: [0, 0] },
                  properties: { pad: "x".repeat(550) },
                },
              ],
              links: [
                {
                  rel: "next",
                  type: "application/geo+json",
                  href: `https://ogc.example.com/collections/c/items?page=${ogcPagesFetched + 1}`,
                },
              ],
            };
            return fakeResponse(JSON.stringify(payload));
          },
          storage,
        }),
      (err: unknown) => err instanceof OfflinePackageError && err.code === "exceedsByteCap",
    );
    assert.equal(ogcPagesFetched, 2);

    // 7. WFS response honors ISO-8859-1 charset declared in XML prolog.
    const wfsLatin1Project: GeoLibreProject = {
      ...createEmptyProject("WFS Latin1"),
      layers: [
        makeLayer({
          id: "wfs-latin1",
          type: "geojson",
          source: {
            type: "geojson",
            service: "wfs",
            url: "https://wfs.example.com/ows?service=WFS&request=GetFeature",
          },
          metadata: { sourceKind: "wfs" },
        }),
      ],
    };
    const latin1Gml =
      '<?xml version="1.0" encoding="ISO-8859-1"?>' +
      '<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:app="http://example.com/app">' +
      "<wfs:member><app:Place><app:name>Caf\xe9</app:name>" +
      '<app:geom><gml:Point srsName="CRS:84"><gml:pos>0 0</gml:pos></gml:Point></app:geom>' +
      "</app:Place></wfs:member></wfs:FeatureCollection>";
    const latin1Bytes = Uint8Array.from(latin1Gml, (ch) => ch.charCodeAt(0) & 0xff);
    const prevDomParser = globalThis.DOMParser;
    const happyWin = new HappyDomWindow();
    (globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser =
      happyWin.DOMParser as unknown as typeof DOMParser;
    try {
      const wfsLatin1Res = await createOfflineDataPackage({
        project: wfsLatin1Project,
        packageName: "WFS Encoded",
        selectedLayerIds: ["wfs-latin1"],
        bbox: [-1, -1, 1, 1],
        minZoom: 0,
        maxZoom: 0,
        fetchImpl: async () =>
          fakeResponse(latin1Bytes, { headers: { "content-type": "application/xml" } }),
        storage,
      });
      assert.equal(wfsLatin1Res.project.layers[0].geojson?.features[0]?.properties?.name, "Café");
    } finally {
      (globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = prevDomParser;
      await happyWin.happyDOM.close();
    }

    // 8. Disjoint repackaged vector footprint omits stale offlinePackageBbox and sets offlinePackageNoOverlap.
    const disjointProject: GeoLibreProject = {
      ...createEmptyProject("Disjoint Repackage"),
      layers: [
        makeLayer({
          id: "disjoint-vec",
          type: "geojson",
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [0.5, 0.5] },
                properties: { id: 1 },
              },
            ],
          },
          metadata: { sourceKind: "offline-package", offlinePackageBbox: [0, 0, 1, 1] },
        }),
      ],
    };
    const disjointRes = await createOfflineDataPackage({
      project: disjointProject,
      packageName: "Disjoint",
      selectedLayerIds: ["disjoint-vec"],
      bbox: [2, 2, 3, 3],
      minZoom: 0,
      maxZoom: 0,
      storage,
    });
    assert.equal(disjointRes.project.layers[0].metadata.offlinePackageBbox, undefined);
    assert.equal(disjointRes.project.layers[0].metadata.offlinePackageNoOverlap, true);
    assert.equal(disjointRes.project.layers[0].metadata.offlinePackageTruncated, true);

    // 9. Malformed Polygon coordinate nesting rejects as invalidFeatureCollection; null geometry stays valid.
    const badGeomProject: GeoLibreProject = {
      ...createEmptyProject("Bad Geometry"),
      layers: [
        makeLayer({
          id: "bad-poly",
          type: "geojson",
          source: { type: "geojson", url: "https://geo.example.com/bad-poly.geojson" },
        }),
        makeLayer({
          id: "null-geom",
          type: "geojson",
          source: { type: "geojson", url: "https://geo.example.com/null-geom.geojson" },
        }),
      ],
    };
    const badGeomRes = await createOfflineDataPackage({
      project: badGeomProject,
      packageName: "Geom Validation",
      selectedLayerIds: ["bad-poly", "null-geom"],
      bbox: [-1, -1, 1, 1],
      minZoom: 0,
      maxZoom: 0,
      fetchImpl: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("bad-poly")) {
          return fakeResponse(
            JSON.stringify({
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  geometry: { type: "Polygon", coordinates: [0, 0] },
                  properties: {},
                },
              ],
            }),
          );
        }
        return fakeResponse(
          JSON.stringify({
            type: "FeatureCollection",
            features: [{ type: "Feature", geometry: null, properties: { code: "A" } }],
          }),
        );
      },
      storage,
    });
    assert.equal(badGeomRes.summary.layerCount, 1);
    assert.equal(badGeomRes.failures[0]?.code, "invalidFeatureCollection");

    // 10. Two failing tile layers both appear on the thrown OfflinePackageError.failedLayers.
    const bothFailProject: GeoLibreProject = {
      ...createEmptyProject("Both Fail"),
      layers: [
        makeLayer({
          id: "fail-1",
          name: "First Tile Layer",
          type: "xyz",
          source: { type: "raster", tiles: ["https://fail1.example.com/{z}/{x}/{y}.png"] },
        }),
        makeLayer({
          id: "fail-2",
          name: "Second Tile Layer",
          type: "xyz",
          source: { type: "raster", tiles: ["https://fail2.example.com/{z}/{x}/{y}.png"] },
        }),
      ],
    };
    await assert.rejects(
      () =>
        createOfflineDataPackage({
          project: bothFailProject,
          packageName: "All Fail",
          selectedLayerIds: ["fail-1", "fail-2"],
          bbox: [-1, -1, 1, 1],
          minZoom: 0,
          maxZoom: 0,
          fetchImpl: async () => new Response("Unavailable", { status: 503 }),
          storage,
        }),
      (err: unknown) =>
        err instanceof OfflinePackageError &&
        err.failedLayers?.length === 2 &&
        err.failedLayers[0].layerId === "fail-1" &&
        err.failedLayers[1].layerId === "fail-2",
    );

    // 11. Protocol handler catches getTile read rejections and records them as missing tiles.
    let recordedMissing = 0;
    const protoRes = await offlineDataPackageProtocolHandler(
      { url: "geolibre-offline-pkg://tile/pkg-err/layer-1/0/0/0" },
      undefined,
      {
        getTile: async () => {
          throw new Error("IndexedDB transaction failed");
        },
        onMissingTile: () => {
          recordedMissing += 1;
        },
      },
    );
    assert.equal(protoRes.data.byteLength, 0);
    assert.equal(recordedMissing, 1);

    // 12. Full-longitude coverage covers antimeridian viewports and 256px covering zoom avoids false zoom warnings.
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [179, -1, 181, 1],
        viewportZoom: 4,
        coverage: {
          packageId: "global",
          name: "Global",
          bbox: [-180, -85, 180, 85],
          createdAt: "2026-01-01T00:00:00.000Z",
          layerIds: ["tiles"],
        },
      }),
      "inside",
    );
    const rasterMeta = new Map([["tiles", { minZoom: 12, maxZoom: 14, tileSize: 256 }]]);
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.45, 37.75, -122.35, 37.85],
        viewportZoom: 11,
        coverage: {
          packageId: "sf-256",
          name: "SF",
          bbox: [-122.5, 37.7, -122.3, 37.9],
          createdAt: "2026-01-01T00:00:00.000Z",
          minZoom: 12,
          maxZoom: 14,
          layerIds: ["tiles"],
        },
        tileSourceMetaByLayerId: rasterMeta,
      }),
      "inside",
    );
    assert.equal(
      evaluateOfflinePackageCoverage({
        viewportBbox: [-122.45, 37.75, -122.35, 37.85],
        viewportZoom: 10.5,
        coverage: {
          packageId: "sf-256",
          name: "SF",
          bbox: [-122.5, 37.7, -122.3, 37.9],
          createdAt: "2026-01-01T00:00:00.000Z",
          minZoom: 12,
          maxZoom: 14,
          layerIds: ["tiles"],
        },
        tileSourceMetaByLayerId: rasterMeta,
      }),
      "zoom",
    );

    // 13. In-memory storage stages tile clones before updating maps so a detached buffer leaves maps untouched.
    const atomicStorage = createMemoryOfflineDataPackageStorage();
    const detachedBuffer = new ArrayBuffer(8);
    structuredClone(detachedBuffer, { transfer: [detachedBuffer] });
    await assert.rejects(() =>
      atomicStorage.savePackage(
        {
          id: "atomic-fail",
          name: "Detached",
          projectName: "Test",
          createdAt: "2026-01-01T00:00:00.000Z",
          bbox: [-1, -1, 1, 1],
          areaKm2: 1,
          layerCount: 1,
          layers: [],
          skippedLayers: [],
          totalBytes: 8,
          totalTiles: 1,
          failedTileCount: 0,
          credentialsRedactedCount: 0,
        },
        "{}",
        [
          {
            key: offlinePackageTileKey("atomic-fail", "l1", 0, 0, 0),
            packageId: "atomic-fail",
            layerId: "l1",
            z: 0,
            x: 0,
            y: 0,
            data: detachedBuffer,
            bytes: 8,
          },
        ],
      ),
    );
    assert.equal((await atomicStorage.listSummaries()).length, 0);
  });
});
