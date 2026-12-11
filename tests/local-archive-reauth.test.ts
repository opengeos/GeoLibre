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
  dismissLocalArchiveReauthPrompt,
  extractLocalPathFromReference,
  extractProjectLocalPaths,
  findUnauthorizedProjectLocalPaths,
  isScopeReauthCancelledError,
  promptRetryLocalArchiveScopeCheck,
  reauthorizeLocalPaths,
} from "../apps/geolibre-desktop/src/lib/local-archive-reauth";
import { useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import { ensurePMTilesExternalLayer } from "../packages/map/src/layer-sync-external-tiles";
import { nextSourceReloadRevision } from "../packages/map/src/layer-sync-common";
import type * as maplibregl from "maplibre-gl";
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
    assert.equal(
      isScopeReauthCancelledError("Plugin directory authorization was cancelled."),
      true,
    );
    assert.equal(isScopeReauthCancelledError("Download cancelled"), false);
    assert.equal(isScopeReauthCancelledError(new Error("Permission denied")), false);

    // Prefix-only fixture with neutral message text proves `[SCOPE_DENIED]` is
    // recognized independently of the legacy phrase fallback.
    assert.equal(isLocalScopeDeniedError(new Error("[SCOPE_DENIED] access blocked")), true);
    // Separate legacy phrase-only assertion without structured prefix.
    assert.equal(
      isLocalScopeDeniedError(
        new Error(
          'Refusing to expose "/pinned/link.tif": target path is outside the authorized filesystem scope.',
        ),
      ),
      true,
    );
    assert.equal(
      isLocalScopeDeniedError(
        new Error(
          '[SCOPE_RESTART_REQUIRED] Access to "/pinned/sub/dem.tif" was restored for future launches, but requires restarting GeoLibre to take effect.',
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

  it("retains retry action for paths denied while a picker is open", async () => {
    const prevTauri = (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevNotifications = useNotificationStore.getState().notifications;
    try {
      const fakeWindow = { __TAURI_INTERNALS__: {} };
      Object.assign(globalThis, { window: fakeWindow, __TAURI_INTERNALS__: {} });
      useNotificationStore.setState({ notifications: [] });

      const pathA = "/folderA/demA.tif";
      const pathB = "/folderB/demB.tif";
      const pending = new Set<string>([pathA]);
      const authorizedCalls: string[][] = [];

      const ok = await reauthorizeLocalPaths(
        [pathA],
        (authorized) => {
          authorizedCalls.push(authorized);
          for (const p of authorized) pending.delete(p);
        },
        {
          getPendingPaths: () => [...pending],
          invokeFn: async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
            if (cmd === "pick_and_authorize_folder") {
              // Simulate a runtime scope denial for TIFF B arriving while the
              // picker for TIFF A is still open.
              pending.add(pathB);
              return { path: "/folderA", cancelled: false } as T;
            }
            if (cmd === "allow_raster_asset") {
              if (args?.path === pathB) {
                throw new Error(
                  `Refusing to expose "${pathB}": target path is outside the authorized filesystem scope.`,
                );
              }
              return undefined as T;
            }
            if (cmd === "check_local_paths_authorized") {
              const requested = (args?.paths as string[]) ?? [];
              return requested.filter((p) => p === pathB) as T;
            }
            throw new Error(`Unexpected command ${cmd}`);
          },
        },
      );

      assert.equal(ok, true);
      assert.deepEqual(authorizedCalls, [[pathA]]);
      assert.deepEqual([...pending], [pathB]);

      const active = useNotificationStore.getState().notifications;
      const reauthToast = active.find((n) => n.dedupeKey === "local-archive-reauth");
      assert.ok(reauthToast, "expected retry toast to remain for still-pending TIFF B");
      assert.ok(reauthToast.action, "expected actionable Authorize button on retry toast");
      assert.ok(
        reauthToast.description?.includes("demB.tif"),
        `expected retry toast to reference demB.tif, got ${reauthToast.description}`,
      );
      assert.equal(
        active.some((n) => n.dedupeKey === "local-archive-reauth-done"),
        false,
        "should not emit Done notice while TIFF B is still pending",
      );

      // Post-verification merge: add pathC AFTER `check_local_paths_authorized`
      // has already captured its path list (`[pathB]`) and returned success for B.
      const pathC = "/folderC/demC.tif";
      const capturedCheckArgs: string[][] = [];
      useNotificationStore.setState({ notifications: [] });
      const ok2 = await reauthorizeLocalPaths(
        [pathB],
        (authorized) => {
          authorizedCalls.push(authorized);
          for (const p of authorized) pending.delete(p);
        },
        {
          getPendingPaths: () => [...pending],
          invokeFn: async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
            if (cmd === "pick_and_authorize_folder") {
              return { path: "/folderB", cancelled: false } as T;
            }
            if (cmd === "allow_raster_asset") {
              return undefined as T;
            }
            if (cmd === "check_local_paths_authorized") {
              const requested = (args?.paths as string[]) ?? [];
              capturedCheckArgs.push([...requested]);
              // Runtime denial for C arrives while verification for B is in flight.
              pending.add(pathC);
              return [] as T;
            }
            throw new Error(`Unexpected command ${cmd}`);
          },
        },
      );
      assert.equal(ok2, true);
      assert.deepEqual(capturedCheckArgs, [[pathB]]);
      assert.deepEqual([...pending], [pathC]);
      const postVerifyToast = useNotificationStore
        .getState()
        .notifications.find((n) => n.dedupeKey === "local-archive-reauth");
      assert.ok(postVerifyToast?.action, "expected retry toast for pathC denied mid-verification");
      assert.ok(postVerifyToast.description?.includes("demC.tif"));

      // Removed layer must not be re-offered when picker is cancelled.
      useNotificationStore.setState({ notifications: [] });
      const okCancel = await reauthorizeLocalPaths([pathC], undefined, {
        getPendingPaths: () => [...pending],
        invokeFn: async <T>(cmd: string): Promise<T> => {
          if (cmd === "pick_and_authorize_folder") {
            pending.delete(pathC);
            return { path: null, cancelled: true } as T;
          }
          throw new Error(`Unexpected command ${cmd}`);
        },
      });
      assert.equal(okCancel, false);
      assert.equal(
        useNotificationStore
          .getState()
          .notifications.some((n) => n.dedupeKey === "local-archive-reauth"),
        false,
        "cancelling after removing the last pending layer must not repost a prompt",
      );

      // Restart-required directory must NOT retire a GeoTIFF that failed for a
      // non-exclusion reason (including a filename containing "requires restarting"),
      // while picking a parent folder (`restartRequired: false`) STILL honors a
      // verified `[SCOPE_RESTART_REQUIRED]` TIFF error.
      const realBlocked = "/data/surveys/real.tif";
      const spoofedMissing = "/data/surveys/area requires restarting.tif";
      pending.clear();
      pending.add(realBlocked);
      pending.add(spoofedMissing);
      const restartRetired: string[][] = [];
      useNotificationStore.setState({ notifications: [] });
      await reauthorizeLocalPaths([realBlocked, spoofedMissing], undefined, {
        getPendingPaths: () => [...pending],
        onRestartPending: (paths) => {
          restartRetired.push(paths);
          for (const p of paths) pending.delete(p);
        },
        invokeFn: async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
          if (cmd === "pick_and_authorize_folder") {
            // Parent folder itself is not forbidden, only child `/data/surveys` is.
            return { path: "/data", cancelled: false, restartRequired: false } as T;
          }
          if (cmd === "allow_raster_asset") {
            if (args?.path === realBlocked) {
              throw new Error(
                `[SCOPE_RESTART_REQUIRED] Access to "${realBlocked}" was restored for future launches, but requires restarting GeoLibre to take effect.`,
              );
            }
            throw new Error(
              `Refusing to expose "${spoofedMissing}": path is not authorized or could not be resolved`,
            );
          }
          if (cmd === "check_local_paths_authorized") {
            return args?.paths as string[] as T;
          }
          throw new Error(`Unexpected command ${cmd}`);
        },
      });
      assert.deepEqual(restartRetired, [[realBlocked]]);
      assert.deepEqual([...pending], [spoofedMissing]);
      const remainingMissingToast = useNotificationStore
        .getState()
        .notifications.find((n) => n.dedupeKey === "local-archive-reauth");
      assert.ok(remainingMissingToast?.action);
      assert.ok(remainingMissingToast.description?.includes("area requires restarting.tif"));

      // Retry Check must verify lexically allowed GeoTIFFs via `allow_raster_asset`
      // before invoking `onAuthorized` so an out-of-scope symlink alias stays pending.
      const symlinkAlias = "/allowed/alias.tif";
      const okVector = "/allowed/parcels.gpkg";
      const retryLayers = [
        makeLayer("tif-alias", {
          type: "cog",
          metadata: { localFilePath: symlinkAlias },
        }),
        makeLayer("vec-ok", {
          type: "geojson",
          sourcePath: okVector,
        }),
      ];
      pending.clear();
      pending.add(symlinkAlias);
      pending.add(okVector);
      const retryAuthorized: string[][] = [];
      useNotificationStore.setState({ notifications: [] });
      promptRetryLocalArchiveScopeCheck(
        retryLayers,
        (authorized) => {
          retryAuthorized.push(authorized);
          for (const p of authorized) pending.delete(p);
        },
        {
          getPendingPaths: () => [...pending],
          invokeFn: async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
            if (cmd === "check_local_paths_authorized") {
              // Lexical check reports both paths as allowed.
              return [] as T;
            }
            if (cmd === "allow_raster_asset" && args?.path === symlinkAlias) {
              throw new Error(
                `[SCOPE_DENIED] Refusing to expose "${symlinkAlias}": target path is outside the authorized filesystem scope.`,
              );
            }
            throw new Error(`Unexpected command ${cmd}`);
          },
        },
      );
      const retryToast = useNotificationStore
        .getState()
        .notifications.find((n) => n.dedupeKey === "local-archive-reauth");
      assert.ok(retryToast?.action);
      retryToast.action.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(retryAuthorized, [[okVector]]);
      assert.deepEqual([...pending], [symlinkAlias]);
      const stillPendingAliasToast = useNotificationStore
        .getState()
        .notifications.find((n) => n.dedupeKey === "local-archive-reauth");
      assert.ok(stillPendingAliasToast?.action);
      assert.ok(stillPendingAliasToast.description?.includes("alias.tif"));
    } finally {
      dismissLocalArchiveReauthPrompt();
      useNotificationStore.setState({ notifications: prevNotifications });
      if (prevTauri === undefined) {
        delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = prevTauri;
      }
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    }
  });

  it("reloads an existing external PMTiles source once per sourceReloadRevision increment", () => {
    const sources = new Map<
      string,
      { url: string; setUrlCalls: string[]; setUrl(url: string): void }
    >();
    let repaints = 0;
    const fakeMap = {
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, spec: { url: string }) => {
        const entry = {
          url: spec.url,
          setUrlCalls: [] as string[],
          setUrl(nextUrl: string) {
            entry.url = nextUrl;
            entry.setUrlCalls.push(nextUrl);
          },
        };
        sources.set(id, entry);
      },
      getLayer: () => undefined,
      addLayer: () => {},
      triggerRepaint: () => {
        repaints += 1;
      },
    } as unknown as maplibregl.Map;

    const pmtilesUrl = "local-pmtiles://localhost/tile?path=%2Fdata%2Fa.pmtiles";
    const baseLayer = makeLayer("local-pmtiles-1", {
      type: "pmtiles",
      style: {} as GeoLibreLayer["style"],
      source: { type: "vector", url: pmtilesUrl },
      metadata: {
        sourceKind: "pmtiles-url",
        externalNativeLayer: true,
        sourceId: "pmtiles-src-1",
        tileType: "raster",
      },
    });

    const getCachedArchive = () => {
      const protocol = (
        globalThis as unknown as {
          __geolibrePMTilesProtocol?: { tiles: Map<string, unknown> };
        }
      ).__geolibrePMTilesProtocol;
      return protocol?.tiles.get(pmtilesUrl);
    };

    ensurePMTilesExternalLayer(fakeMap, baseLayer, ["pmtiles-layer-1"]);
    const source = sources.get("pmtiles-src-1");
    assert.ok(source, "initial sync should add PMTiles source");
    const archiveBefore = getCachedArchive();
    assert.ok(archiveBefore, "initial sync should register PMTiles archive on shared protocol");
    assert.equal(source.setUrlCalls.length, 0);
    assert.equal(repaints, 0);

    // Bumping sourceReloadRevision reloads the existing source and replaces
    // the cached PMTiles archive instance once.
    const rev1 = { ...baseLayer, metadata: { ...baseLayer.metadata, sourceReloadRevision: 1 } };
    ensurePMTilesExternalLayer(fakeMap, rev1, ["pmtiles-layer-1"]);
    const archiveAfterRev1 = getCachedArchive();
    assert.ok(archiveAfterRev1);
    assert.notEqual(archiveAfterRev1, archiveBefore);
    assert.equal(source.setUrlCalls.length, 1);
    assert.equal(repaints, 1);

    // Repeating sync with the same revision is a no-op and retains the archive.
    ensurePMTilesExternalLayer(fakeMap, rev1, ["pmtiles-layer-1"]);
    assert.equal(getCachedArchive(), archiveAfterRev1);
    assert.equal(source.setUrlCalls.length, 1);
    assert.equal(repaints, 1);

    // A subsequent revision bump reloads once more.
    const rev2 = { ...baseLayer, metadata: { ...baseLayer.metadata, sourceReloadRevision: 2 } };
    ensurePMTilesExternalLayer(fakeMap, rev2, ["pmtiles-layer-1"]);
    assert.notEqual(getCachedArchive(), archiveAfterRev1);
    assert.equal(source.setUrlCalls.length, 2);
    assert.equal(repaints, 2);

    // Removing and remounting a fresh source with the same layer ID (e.g.
    // copied project B) resets the revision ledger so revision 1 reloads again.
    sources.delete("pmtiles-src-1");
    ensurePMTilesExternalLayer(fakeMap, baseLayer, ["pmtiles-layer-1"]);
    const recreatedSource = sources.get("pmtiles-src-1");
    assert.ok(recreatedSource);
    ensurePMTilesExternalLayer(fakeMap, rev1, ["pmtiles-layer-1"]);
    assert.equal(recreatedSource.setUrlCalls.length, 1);

    // Advancing `projectGeneration` (opening project B with the same basemap
    // and layer ID so the existing MapLibre source survives) still resets the
    // reload ledger so revision 1 reloads the surviving source cleanly.
    const prevGen = useAppStore.getState().projectGeneration;
    try {
      useAppStore.setState({ projectGeneration: prevGen + 1 });
      ensurePMTilesExternalLayer(fakeMap, rev1, ["pmtiles-layer-1"]);
      assert.equal(recreatedSource.setUrlCalls.length, 2);
      // Duplicate suppression still holds within the new project generation.
      ensurePMTilesExternalLayer(fakeMap, rev1, ["pmtiles-layer-1"]);
      assert.equal(recreatedSource.setUrlCalls.length, 2);

      // Imported out-of-range revisions (> Number.MAX_SAFE_INTEGER) normalize
      // to 0 on mount/increment/consume so re-authorization always advances.
      sources.delete("pmtiles-src-1");
      const saturatedLayer = {
        ...baseLayer,
        metadata: { ...baseLayer.metadata, sourceReloadRevision: Number.MAX_SAFE_INTEGER + 10 },
      };
      ensurePMTilesExternalLayer(fakeMap, saturatedLayer, ["pmtiles-layer-1"]);
      const saturatedSource = sources.get("pmtiles-src-1");
      assert.ok(saturatedSource);
      const nextRev = nextSourceReloadRevision(saturatedLayer.metadata.sourceReloadRevision);
      assert.equal(nextRev, 1);
      ensurePMTilesExternalLayer(
        fakeMap,
        {
          ...saturatedLayer,
          metadata: { ...saturatedLayer.metadata, sourceReloadRevision: nextRev },
        },
        ["pmtiles-layer-1"],
      );
      assert.equal(saturatedSource.setUrlCalls.length, 1);

      // Accepted upper-bound revision (`Number.MAX_SAFE_INTEGER - 1`) advances
      // to `Number.MAX_SAFE_INTEGER`, wraps cleanly to `1`, and preserves
      // duplicate suppression at each step.
      sources.delete("pmtiles-src-1");
      const nearMaxLayer = {
        ...baseLayer,
        metadata: { ...baseLayer.metadata, sourceReloadRevision: Number.MAX_SAFE_INTEGER - 1 },
      };
      ensurePMTilesExternalLayer(fakeMap, nearMaxLayer, ["pmtiles-layer-1"]);
      const nearMaxSource = sources.get("pmtiles-src-1");
      assert.ok(nearMaxSource);
      assert.equal(nearMaxSource.setUrlCalls.length, 0);

      const atMaxRev = nextSourceReloadRevision(nearMaxLayer.metadata.sourceReloadRevision);
      assert.equal(atMaxRev, Number.MAX_SAFE_INTEGER);
      const atMaxLayer = {
        ...nearMaxLayer,
        metadata: { ...nearMaxLayer.metadata, sourceReloadRevision: atMaxRev },
      };
      ensurePMTilesExternalLayer(fakeMap, atMaxLayer, ["pmtiles-layer-1"]);
      assert.equal(nearMaxSource.setUrlCalls.length, 1);
      // Duplicate at MAX_SAFE_INTEGER is suppressed.
      ensurePMTilesExternalLayer(fakeMap, atMaxLayer, ["pmtiles-layer-1"]);
      assert.equal(nearMaxSource.setUrlCalls.length, 1);

      const wrappedRev = nextSourceReloadRevision(atMaxLayer.metadata.sourceReloadRevision);
      assert.equal(wrappedRev, 1);
      const wrappedLayer = {
        ...atMaxLayer,
        metadata: { ...atMaxLayer.metadata, sourceReloadRevision: wrappedRev },
      };
      ensurePMTilesExternalLayer(fakeMap, wrappedLayer, ["pmtiles-layer-1"]);
      assert.equal(nearMaxSource.setUrlCalls.length, 2);
      // Duplicate after rollover is suppressed, and subsequent increment advances.
      ensurePMTilesExternalLayer(fakeMap, wrappedLayer, ["pmtiles-layer-1"]);
      assert.equal(nearMaxSource.setUrlCalls.length, 2);
      const postWrapRev = nextSourceReloadRevision(wrappedLayer.metadata.sourceReloadRevision);
      assert.equal(postWrapRev, 2);
      ensurePMTilesExternalLayer(
        fakeMap,
        {
          ...wrappedLayer,
          metadata: { ...wrappedLayer.metadata, sourceReloadRevision: postWrapRev },
        },
        ["pmtiles-layer-1"],
      );
      assert.equal(nearMaxSource.setUrlCalls.length, 3);
    } finally {
      useAppStore.setState({ projectGeneration: prevGen });
    }
  });
});
