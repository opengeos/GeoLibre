import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { useAppStore, type GeoLibreLayer } from "../packages/core/src/index";
import {
  clearAllDeferredRasterLayerIds,
  isLocalScopeDeniedError,
  isRasterLayerDeferred,
  markRasterLayersDeferred,
  markRasterLayersRestorePending,
  RASTER_SOURCE_KIND,
  syncRasterLayersToStoreWithOptions,
  unmarkRasterLayersRestorePending,
} from "../packages/plugins/src/plugins/raster-layer-sync";
import {
  extractLocalPathFromReference,
  extractProjectLocalPaths,
  findUnauthorizedProjectLocalPaths,
  isScopeReauthCancelledError,
} from "../apps/geolibre-desktop/src/lib/local-archive-reauth";
import { selectLocalFileLayersToReload } from "../apps/geolibre-desktop/src/lib/restore-local-layers";

function makeLayer(id: string, patch: Partial<GeoLibreLayer>): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "vector",
    visible: true,
    opacity: 1,
    metadata: {},
    ...patch,
  } as GeoLibreLayer;
}

describe("local-archive-reauth", () => {
  it("extracts absolute paths from local protocol URLs and raw paths", () => {
    assert.equal(
      extractLocalPathFromReference("/Users/alice/maps/parcels.gpkg"),
      "/Users/alice/maps/parcels.gpkg",
    );
    assert.equal(
      extractLocalPathFromReference(String.raw`C:\data\dem.tif`),
      String.raw`C:\data\dem.tif`,
    );
    assert.equal(
      extractLocalPathFromReference(
        "mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fdata%2Ftiles.mbtiles",
      ),
      "/data/tiles.mbtiles",
    );
    // Literal `%20` in a filename (encoded as `%2520` in query param) must not
    // be double-decoded by `extractLocalPathFromReference`.
    assert.equal(
      extractLocalPathFromReference(
        "mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fdata%2Fa%2520b.mbtiles",
      ),
      "/data/a%20b.mbtiles",
    );
    assert.equal(
      extractLocalPathFromReference(
        "http://local-pmtiles.localhost/file?path=C%3A%5Cmaps%5Cworld.pmtiles",
      ),
      String.raw`C:\maps\world.pmtiles`,
    );
    assert.equal(
      extractLocalPathFromReference("local-cog://localhost/file?path=%2Fsurvey%2Fortho.tif"),
      "/survey/ortho.tif",
    );
    assert.equal(
      extractLocalPathFromReference(
        "local-vector://localhost/tile/{z}/{x}/{y}.pbf?path=%2Fvectors%2Froads.parquet&layer=roads",
      ),
      "/vectors/roads.parquet",
    );
    assert.equal(
      extractLocalPathFromReference("geolibre-mbtiles:///var/gis/base.mbtiles"),
      "/var/gis/base.mbtiles",
    );

    // Remote URLs and relative paths are ignored.
    assert.equal(extractLocalPathFromReference("https://example.com/tiles.pmtiles"), null);
    assert.equal(extractLocalPathFromReference("s3://bucket/dem.tif"), null);
    assert.equal(extractLocalPathFromReference("relative/file.geojson"), null);
  });

  it("collects deduplicated local file references across project layers", () => {
    const layers: GeoLibreLayer[] = [
      makeLayer("l1", {
        sourcePath: "/data/buildings.geojson",
        metadata: { localFilePath: "/data/buildings.geojson" },
      }),
      makeLayer("l2", {
        metadata: {
          localFilePath: "/data/terrain.tif",
          cogUrl: "local-cog://localhost/file?path=%2Fdata%2Fterrain.tif",
        },
      }),
      makeLayer("l3", {
        metadata: {
          tiles: ["mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fdata%2Fbasemap.mbtiles"],
        },
      }),
      makeLayer("l4", {
        metadata: {
          pmtilesUrl: "local-pmtiles://localhost/file?path=%2Fdata%2Fworld.pmtiles",
          url: "https://remote.example/ignore.geojson",
        },
      }),
      // Add Data MBTiles layers store the local path only in `layer.source.tiles`.
      makeLayer("l5", {
        source: {
          type: "vector",
          tiles: ["mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fdata%2Fadd-data.mbtiles"],
        },
      }),
    ];

    assert.deepEqual(extractProjectLocalPaths(layers), [
      "/data/buildings.geojson",
      "/data/terrain.tif",
      "/data/basemap.mbtiles",
      "/data/world.pmtiles",
      "/data/add-data.mbtiles",
    ]);
  });

  it("queries check_local_paths_authorized and returns only unauthorized paths", async () => {
    const layers: GeoLibreLayer[] = [
      makeLayer("l1", { sourcePath: "/granted/a.gpkg" }),
      makeLayer("l2", {
        metadata: {
          tiles: ["mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fmissing%2Fb.mbtiles"],
        },
      }),
    ];

    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const unauthorized = await findUnauthorizedProjectLocalPaths(layers, {
      invokeFn: async <T>(cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, args });
        return ["/missing/b.mbtiles"] as T;
      },
    });

    assert.deepEqual(unauthorized, ["/missing/b.mbtiles"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "check_local_paths_authorized");
    assert.deepEqual(calls[0].args, {
      paths: ["/granted/a.gpkg", "/missing/b.mbtiles"],
    });
  });

  it("filters reloadable local file layers cleanly with skipPaths, onlyPaths, and idempotence", () => {
    const layers: GeoLibreLayer[] = [
      makeLayer("authorized", {
        type: "geojson",
        sourcePath: "/granted/roads.geojson",
        metadata: { localFileReloadable: true },
      }),
      makeLayer("deferred", {
        type: "geojson",
        sourcePath: "/pending/parcels.geojson",
        metadata: { localFileReloadable: true },
      }),
      makeLayer("alreadyLoaded", {
        type: "geojson",
        sourcePath: "/pending/parcels.geojson",
        geojson: { type: "FeatureCollection", features: [] },
        metadata: { localFileReloadable: true },
      }),
    ];

    // Initial pass skips unauthorized paths while immediately restoring authorized ones.
    const initial = selectLocalFileLayersToReload(layers, {
      skipPaths: new Set(["/pending/parcels.geojson"]),
    });
    assert.deepEqual(
      initial.map((l) => l.id),
      ["authorized"],
    );

    // Re-authorization callback reloads only newly authorized unloaded layers
    // without touching already-loaded or unrelated layers.
    const afterAuth = selectLocalFileLayersToReload(layers, {
      onlyPaths: new Set(["/pending/parcels.geojson"]),
    });
    assert.deepEqual(
      afterAuth.map((l) => l.id),
      ["deferred"],
    );
  });

  it("preserves deferred unauthorized raster records during control-to-store sync while pruning removed rasters", () => {
    const prevLayers = useAppStore.getState().layers;
    try {
      clearAllDeferredRasterLayerIds();
      useAppStore.setState({
        layers: [
          makeLayer("deferred-tif", {
            type: "cog",
            metadata: {
              sourceKind: RASTER_SOURCE_KIND,
              externalNativeLayer: true,
              localFilePath: "/pending/dem.tif",
            },
          }),
          makeLayer("removed-tif", {
            type: "cog",
            metadata: {
              sourceKind: RASTER_SOURCE_KIND,
              externalNativeLayer: true,
              localFilePath: "/granted/old.tif",
            },
          }),
        ],
      });
      markRasterLayersDeferred(["deferred-tif"]);
      syncRasterLayersToStoreWithOptions({
        getRasters: () => [],
        removeRaster: () => {},
        reorderRaster: () => {},
        setRasterState: () => {},
        setVisible: () => {},
      });
      const remainingIds = useAppStore.getState().layers.map((l) => l.id);
      assert.deepEqual(remainingIds, ["deferred-tif"]);
    } finally {
      clearAllDeferredRasterLayerIds();
      useAppStore.setState({ layers: prevLayers });
    }
  });

  it("protects in-flight remote rasters from targeted sync and scopes deferrals to project generation", () => {
    const prevLayers = useAppStore.getState().layers;
    const prevGen = useAppStore.getState().projectGeneration;
    try {
      clearAllDeferredRasterLayerIds();
      useAppStore.setState({
        projectGeneration: prevGen + 10,
        layers: [
          makeLayer("deferred-tif", {
            type: "cog",
            metadata: {
              sourceKind: RASTER_SOURCE_KIND,
              externalNativeLayer: true,
              localFilePath: "/pending/dem.tif",
            },
          }),
          makeLayer("pending-remote", {
            type: "cog",
            source: { type: "raster", url: "s3://bucket/ortho.tif" },
            metadata: {
              sourceKind: RASTER_SOURCE_KIND,
              externalNativeLayer: true,
            },
          }),
        ],
      });
      markRasterLayersDeferred(["deferred-tif"]);
      const staleToken = markRasterLayersRestorePending(["pending-remote"]);
      assert.equal(isRasterLayerDeferred("deferred-tif"), true);

      syncRasterLayersToStoreWithOptions({
        getRasters: () => [],
        removeRaster: () => {},
        reorderRaster: () => {},
        setRasterState: () => {},
        setVisible: () => {},
      });
      assert.deepEqual(
        useAppStore.getState().layers.map((l) => l.id),
        ["deferred-tif", "pending-remote"],
      );

      // A newer restore marking the same ID must stay protected even if an
      // earlier restore releases its stale token afterward.
      const newerToken = markRasterLayersRestorePending(["pending-remote"]);
      unmarkRasterLayersRestorePending(staleToken);
      syncRasterLayersToStoreWithOptions({
        getRasters: () => [],
        removeRaster: () => {},
        reorderRaster: () => {},
        setRasterState: () => {},
        setVisible: () => {},
      });
      assert.deepEqual(
        useAppStore.getState().layers.map((l) => l.id),
        ["deferred-tif", "pending-remote"],
      );

      unmarkRasterLayersRestorePending(newerToken);
      syncRasterLayersToStoreWithOptions({
        getRasters: () => [],
        removeRaster: () => {},
        reorderRaster: () => {},
        setRasterState: () => {},
        setVisible: () => {},
      });
      assert.deepEqual(
        useAppStore.getState().layers.map((l) => l.id),
        ["deferred-tif"],
      );

      // Advancing projectGeneration automatically drops stale deferrals.
      useAppStore.setState({ projectGeneration: prevGen + 11 });
      assert.equal(isRasterLayerDeferred("deferred-tif"), false);
    } finally {
      clearAllDeferredRasterLayerIds();
      useAppStore.setState({ layers: prevLayers, projectGeneration: prevGen });
    }
  });

  it("normalizes bare Windows archive URLs before checking POSIX leading slashes", () => {
    assert.equal(
      extractLocalPathFromReference("mbtiles:///C:/data/a.mbtiles"),
      "C:/data/a.mbtiles",
    );
    assert.equal(
      extractLocalPathFromReference("geolibre-mbtiles:///D:/maps/tiles.mbtiles"),
      "D:/maps/tiles.mbtiles",
    );
    assert.equal(
      extractLocalPathFromReference("mbtiles:///var/gis/a.mbtiles"),
      "/var/gis/a.mbtiles",
    );
  });

  it("detects user cancellation and native scope-denial errors", () => {
    assert.equal(
      isScopeReauthCancelledError(
        new Error("Re-authorization of the revoked folder was cancelled."),
      ),
      true,
    );
    assert.equal(isScopeReauthCancelledError("Operation canceled by user"), true);
    assert.equal(isScopeReauthCancelledError(new Error("Permission denied")), false);

    assert.equal(
      isLocalScopeDeniedError(
        new Error(
          'Refusing to expose "/pinned/link.tif": target path is outside the authorized filesystem scope.',
        ),
      ),
      true,
    );
    // Deleted TIFFs inside an authorized folder and uniform out-of-scope errors
    // must NOT trigger a futile folder re-authorization prompt.
    assert.equal(
      isLocalScopeDeniedError(
        new Error(
          'Local raster file could not be found: "/pinned/deleted.tif" (it may have been moved or deleted).',
        ),
      ),
      false,
    );
    assert.equal(
      isLocalScopeDeniedError(
        new Error(
          'Refusing to expose "/other/a.tif": path is not authorized or could not be resolved',
        ),
      ),
      false,
    );
    assert.equal(isLocalScopeDeniedError(new Error("ENOENT: file not found")), false);
  });
});
