import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  createLayerSliceSelector,
  extractDerivationDependencies,
  getLayerFeatureCount,
  hasDisallowedAutomaticSqlAccess,
  isFetchedGeoJson,
  nextSourceReloadRevision,
  normalizeSourceReloadRevision,
  runQuietly,
  useAppStore,
  useLayerIds,
  useLayerSlices,
} from "@geolibre/core";
import type { GeoLibreLayer } from "@geolibre/core";
import {
  reloadVectorControlLayer,
  replayVectorControlLayerById,
} from "@geolibre/plugins/maplibre-vector";
import { isLayerRefreshBlockedByLiveEdits } from "../../../lib/layer-refresh-edits";
import {
  getLayerRefreshConfig,
  getRefreshFailureLayerPatch,
  isLayerEffectivelyVisible,
  isRefreshableLayer,
  isTileRefreshLayer,
  isVectorControlRefreshLayer,
  refreshGeoJsonLayer,
  setLayerConnectionResult,
  setLayerRefreshConfig,
  supportsAutoRefresh,
} from "../../../lib/layer-refresh";
import { isIcebergLayer, refreshIcebergLayer } from "../../../lib/iceberg";
import {
  getLayerWatchConfig,
  isLocalFileLayer,
  reloadLocalFileLayer,
  setLayerWatchConfig,
} from "../../../lib/local-file-watch";
import {
  getSqlQueryLayerConfig,
  isSqlQueryLayer,
  refreshSqlQueryLayer,
  resolveSqlQueryLayerSql,
} from "../../../lib/sql-query-layer";
import { isTauri } from "../../../lib/is-tauri";
import {
  REFRESH_STATUS_DURATION_MS,
  SYNC_CLOCK_TICK_MS,
  type LayerRefreshStatus,
  type LayerRefreshTimer,
} from "./layer-panel-utils";
import { readMssqlTable } from "@geolibre/processing/sidecar-client";
import { MssqlReconnectRequiredError, withMssqlSession } from "../../../lib/mssql-sessions";
import {
  reconcileMssqlWritebackMetadata,
  rememberMssqlLoadedRows,
} from "../../../lib/mssql-writeback";

interface UseLayerRefreshOptions {
  /** Whether the panel is collapsed to its rail (pauses the sync clock). */
  isCollapsed: boolean;
}

// The hook is called by the app shell, so it subscribes only to the layer
// fields each scheduler reads rather than to the whole `layers` array: an
// opacity drag or a style edit must not re-render the shell. Each effect below
// does the same work it would on any layer change, but now runs only when its
// own slice changes, and reads the full, current layer record from the store
// when it needs one.

/** WFS GetFeature layers, for the hydration bootstrap. */
const selectWfsLayers = () =>
  createLayerSliceSelector((layer) =>
    layer.type === "geojson" && layer.metadata.sourceKind === "wfs-getfeature"
      ? { id: layer.id, url: layer.source.url as unknown, hasGeojson: Boolean(layer.geojson) }
      : null,
  );

/** Layers with auto-refresh on, their cadence, and visibility fields. */
const selectAutoRefreshLayers = () =>
  createLayerSliceSelector((layer) => {
    const config = getLayerRefreshConfig(layer);
    if (!config.enabled || !isRefreshableLayer(layer) || !supportsAutoRefresh(layer)) return null;
    return {
      id: layer.id,
      intervalMs: config.intervalMs,
      visible: layer.visible,
      groupId: layer.groupId ?? null,
    };
  });

/** Local-file layers with watch mode on, and the path to watch. */
const selectWatchedLayers = () =>
  createLayerSliceSelector((layer) => {
    if (!isLocalFileLayer(layer) || !getLayerWatchConfig(layer).enabled) return null;
    const path = layer.sourcePath;
    if (typeof path !== "string" || !path) return null;
    return { id: layer.id, path };
  });

/** Read one layer's current record from the store. */
function currentLayer(layerId: string): GeoLibreLayer | undefined {
  return useAppStore.getState().layers.find((candidate) => candidate.id === layerId);
}

/** Whether a layer is currently visible after folding ancestor group visibility. */
function isLiveLayerVisible(layer: GeoLibreLayer): boolean {
  return isLayerEffectivelyVisible(layer, useAppStore.getState().layerGroups);
}

interface InFlightRefresh {
  layerId: string;
  generation: number;
  automatic: boolean;
  controller: AbortController;
}

/**
 * Per-layer status notes plus everything that refreshes a layer's data: the
 * manual Refresh/Reload action, auto-refresh interval timers, the catch-up on
 * returning to the tab, and the local-file watchers. The status notes are also
 * the feedback row the layer actions write to (export, save, style copy), so
 * the setters are returned alongside the refresh handlers.
 *
 * @param options - The panel's collapse state.
 * @returns The status map, its setters, and the refresh handlers.
 */
export function useLayerRefresh({ isCollapsed }: UseLayerRefreshOptions) {
  const { t } = useTranslation();
  const projectGeneration = useAppStore((s) => s.projectGeneration);
  const updateLayer = useAppStore((s) => s.updateLayer);
  const [refreshStatuses, setRefreshStatuses] = useState<Record<string, LayerRefreshStatus>>({});
  const [tileReloadRequestedAt, setTileReloadRequestedAt] = useState<Record<string, string>>({});
  const tileReloadRequestedAtRef = useRef<Record<string, string>>({});
  const markMssqlRefreshRequired = useCallback(
    (layerId: string) => {
      updateLayer(layerId, { mssqlWritebackPending: true });
    },
    [updateLayer],
  );
  // "Last synced <relative time>" is derived from the clock, not from store
  // state, so without a tick the label would keep reading "a few seconds ago"
  // until an unrelated re-render happened to recompute it. Tick once a minute
  // while the panel is open and at least one layer carries a sync timestamp.
  const [, setSyncClockTick] = useState(0);
  const hasStoredSyncTimestamps = useAppStore((s) =>
    s.layers.some((layer) => Boolean(layer.connection?.lastSyncedAt)),
  );
  const hasSyncTimestamps =
    hasStoredSyncTimestamps || Object.keys(tileReloadRequestedAt).length > 0;
  const layerIds = useLayerIds();
  const layerGroups = useAppStore((s) => s.layerGroups);
  const wfsLayers = useLayerSlices(useMemo(selectWfsLayers, []));
  const autoRefreshLayers = useLayerSlices(useMemo(selectAutoRefreshLayers, []));
  const activeAutoRefreshLayers = useMemo(() => {
    if (autoRefreshLayers.length === 0) return [];
    const groupById = new Map(layerGroups.map((group) => [group.id, group]));
    return autoRefreshLayers.filter((entry) =>
      isLayerEffectivelyVisible(
        { visible: entry.visible, groupId: entry.groupId ?? undefined },
        groupById,
      ),
    );
  }, [autoRefreshLayers, layerGroups]);
  const watchedLayers = useLayerSlices(useMemo(selectWatchedLayers, []));
  useEffect(() => {
    if (isCollapsed || !hasSyncTimestamps) return;
    const timer = window.setInterval(
      () => setSyncClockTick((tick) => tick + 1),
      SYNC_CLOCK_TICK_MS,
    );
    return () => window.clearInterval(timer);
  }, [isCollapsed, hasSyncTimestamps]);
  const refreshingLayerIdsRef = useRef(new Set<string>());
  const inFlightControllersRef = useRef(new Map<string, InFlightRefresh>());
  const activeStatusOwnerRef = useRef(new Map<string, AbortController>());
  // Tracks the highest sourceReloadRevision issued per (projectGeneration, layerId)
  // so an undo that restores an older metadata snapshot cannot cause the next
  // tile refresh to reissue a revision the renderer ledger already applied.
  const lastIssuedReloadRevisionRef = useRef(new Map<string, number>());
  // Baseline timestamps seeded when a tile layer's auto-refresh timer starts so
  // returning to the tab before one interval elapses does not fire an immediate reload.
  const tileReloadBaselineAtRef = useRef(new Map<string, number>());
  const observedWfsSourceUrlsRef = useRef(new Map<string, unknown>());
  const observedWfsGenerationRef = useRef(projectGeneration);
  const refreshTimersRef = useRef(new Map<string, LayerRefreshTimer>());
  const refreshStatusTimersRef = useRef(new Map<string, number>());
  // Active filesystem watchers for "watch local file" layers, keyed by layer id.
  // `path` lets us restart the watch if a layer's source path ever changes;
  // `unwatch` tears it down (and doubles as a cancel flag while `watch()` is
  // still resolving — see the watch-lifecycle effect below).
  const watchUnsubsRef = useRef(new Map<string, { path: string; unwatch: () => void }>());

  const clearRefreshStatusTimer = useCallback((layerId: string) => {
    const timer = refreshStatusTimersRef.current.get(layerId);
    if (!timer) return;
    window.clearTimeout(timer);
    refreshStatusTimersRef.current.delete(layerId);
  }, []);

  const scheduleStatusClear = useCallback(
    (layerId: string) => {
      clearRefreshStatusTimer(layerId);
      const timer = window.setTimeout(() => {
        refreshStatusTimersRef.current.delete(layerId);
        setRefreshStatuses((current) => {
          // Keep in-flight statuses; only fade finished success/error notes.
          if (!current[layerId] || current[layerId].type === "refreshing") {
            return current;
          }
          const next = { ...current };
          delete next[layerId];
          return next;
        });
      }, REFRESH_STATUS_DURATION_MS);
      refreshStatusTimersRef.current.set(layerId, timer);
    },
    [clearRefreshStatusTimer],
  );

  const setBlockedByEditsStatus = useCallback(
    (layerId: string) => {
      clearRefreshStatusTimer(layerId);
      setRefreshStatuses((current) => ({
        ...current,
        [layerId]: {
          type: "warning",
          message: t("layers.refreshBlockedPendingEdits"),
        },
      }));
      scheduleStatusClear(layerId);
    },
    [clearRefreshStatusTimer, scheduleStatusClear, t],
  );

  const handleRefreshLayer = useCallback(
    async (layer: GeoLibreLayer, automatic = false, userAsked = !automatic) => {
      const requestGeneration = useAppStore.getState().projectGeneration;
      const requestSourceUrl = layer.source.url;
      const mssqlRecoveryRefresh = layer.mssqlWritebackPending === true;
      if (!mssqlRecoveryRefresh) {
        if (automatic && !isLiveLayerVisible(layer)) return;
        if (isLayerRefreshBlockedByLiveEdits(layer)) {
          if (automatic) return;
          setBlockedByEditsStatus(layer.id);
          return;
        }
      }
      const getCurrentRequestLayer = (): GeoLibreLayer | undefined => {
        const state = useAppStore.getState();
        if (state.projectGeneration !== requestGeneration) return undefined;
        const current = state.layers.find((candidate) => candidate.id === layer.id);
        if (
          !current ||
          current.source.url !== requestSourceUrl ||
          current.sourcePath !== layer.sourcePath
        ) {
          return undefined;
        }
        return current;
      };
      const requestKey = `${requestGeneration}:${layer.id}:${requestSourceUrl}`;
      if (refreshingLayerIdsRef.current.has(requestKey)) return;

      refreshingLayerIdsRef.current.add(requestKey);
      const abortController = new AbortController();
      inFlightControllersRef.current.set(requestKey, {
        layerId: layer.id,
        generation: requestGeneration,
        automatic,
        controller: abortController,
      });
      activeStatusOwnerRef.current.set(layer.id, abortController);
      clearRefreshStatusTimer(layer.id);
      setRefreshStatuses((current) => ({
        ...current,
        [layer.id]: {
          type: "refreshing",
          message: automatic ? t("layers.refreshingAuto") : t("layers.refreshing"),
        },
      }));

      let sqlResolvedAtStart: string | null = null;
      let sqlSourcesAtStart: Array<{
        id: string;
        name: string;
        geojson: unknown;
        datasetId: unknown;
      }> | null = null;
      const ownsLayerStatus = () => activeStatusOwnerRef.current.get(layer.id) === abortController;
      const clearLayerRefreshStatus = () => {
        if (!ownsLayerStatus()) return;
        activeStatusOwnerRef.current.delete(layer.id);
        setRefreshStatuses((current) => {
          if (!(layer.id in current)) return current;
          const next = { ...current };
          delete next[layer.id];
          return next;
        });
      };
      // Pure commit predicate passed into async plugin replay/adoption paths.
      const canCommitSilently = (latest: GeoLibreLayer): boolean => {
        if (abortController.signal.aborted) return false;
        if (mssqlRecoveryRefresh) return true;
        if (automatic && !isLiveLayerVisible(latest)) return false;
        return !isLayerRefreshBlockedByLiveEdits(latest);
      };
      // Guard right before writing refreshed data so cancelled requests, edits
      // started while a request was in flight, or hiding a layer during an
      // automatic tick never overwrite store data.
      const canCommitRefreshResult = (latest: GeoLibreLayer): boolean => {
        if (abortController.signal.aborted) {
          clearLayerRefreshStatus();
          return false;
        }
        if (mssqlRecoveryRefresh) return true;
        if (automatic && !isLiveLayerVisible(latest)) {
          clearLayerRefreshStatus();
          return false;
        }
        if (isLayerRefreshBlockedByLiveEdits(latest)) {
          if (automatic) {
            clearLayerRefreshStatus();
          } else {
            setBlockedByEditsStatus(layer.id);
          }
          return false;
        }
        return true;
      };
      // A load that nobody asked for is no edit, unless it replaces features the layer has. That
      // takes an undo step, as only the history still holds the old ones.
      const writeResult = (
        before: GeoLibreLayer,
        patch: Partial<GeoLibreLayer>,
        replaceFetched = false,
      ) => {
        const write = () => updateLayer(layer.id, patch);
        // An ArcGIS layer has already written its features itself, as a step if they are one.
        const isWritten = patch.geojson !== undefined && patch.geojson === before.geojson;
        const replacesFeatures = patch.geojson && getLayerFeatureCount(before) > 0;
        if (!isWritten && (userAsked || replacesFeatures)) write();
        else runQuietly(write, replaceFetched ? { replaceFetched: true } : undefined);
      };
      const snapshotSqlSources = (
        targetLayer: GeoLibreLayer,
        allLayers: readonly GeoLibreLayer[],
      ) => {
        const config = getSqlQueryLayerConfig(targetLayer);
        // Extract only the upstream layers referenced by the exact metadata SQL
        // that refreshSqlQueryLayer executes (even when autoUpdate is false).
        const probeLayer: GeoLibreLayer = config
          ? {
              ...targetLayer,
              derivation: {
                kind: "sql-query",
                engine: config.engine,
                sql: config.sql,
                autoUpdate: true,
              },
            }
          : targetLayer;
        const referencedIds = new Set(
          extractDerivationDependencies(probeLayer, allLayers).upstreamLayerIds,
        );
        return allLayers
          .filter((candidate) => candidate.id !== targetLayer.id && referencedIds.has(candidate.id))
          .map((candidate) => ({
            id: candidate.id,
            name: candidate.name,
            geojson: candidate.geojson,
            datasetId: candidate.datasetId,
          }));
      };
      const isSqlRefreshSuperseded = (): boolean => {
        if (sqlResolvedAtStart === null) return false;
        const liveState = useAppStore.getState();
        const liveLayer = liveState.layers.find((candidate) => candidate.id === layer.id);
        if (!liveLayer) return true;
        try {
          const liveResolved = resolveSqlQueryLayerSql(liveLayer, liveState.appParameters);
          if (liveResolved === null || liveResolved !== sqlResolvedAtStart) {
            return true;
          }
        } catch {
          return true;
        }
        if (sqlSourcesAtStart) {
          const liveSources = snapshotSqlSources(liveLayer, liveState.layers);
          if (liveSources.length !== sqlSourcesAtStart.length) return true;
          for (let i = 0; i < liveSources.length; i++) {
            if (
              liveSources[i].id !== sqlSourcesAtStart[i].id ||
              liveSources[i].name !== sqlSourcesAtStart[i].name ||
              liveSources[i].geojson !== sqlSourcesAtStart[i].geojson ||
              liveSources[i].datasetId !== sqlSourcesAtStart[i].datasetId
            ) {
              return true;
            }
          }
        }
        return false;
      };

      try {
        if (mssqlRecoveryRefresh) {
          const connectionId =
            typeof layer.metadata.mssqlConnectionId === "string"
              ? layer.metadata.mssqlConnectionId
              : "";
          const table =
            typeof layer.metadata.mssqlTable === "string" ? layer.metadata.mssqlTable : "";
          if (!connectionId || !table) {
            throw new Error(t("layers.saveEditsMssqlNoConnection"));
          }
          const schema =
            typeof layer.metadata.mssqlSchema === "string" ? layer.metadata.mssqlSchema : "dbo";
          const geometryColumn =
            typeof layer.metadata.mssqlGeometryColumn === "string"
              ? layer.metadata.mssqlGeometryColumn
              : undefined;
          const refreshed = await withMssqlSession(connectionId, (sessionId) =>
            readMssqlTable({
              session_id: sessionId,
              schema_name: schema,
              table,
              geometry_column: geometryColumn,
              excluded_fields: layer.fieldVisibility
                ? Object.keys(layer.fieldVisibility).filter(
                    (key) => layer.fieldVisibility![key] === "excluded",
                  )
                : undefined,
            }),
          );
          const latest = getCurrentRequestLayer();
          if (!latest) return;
          updateLayer(layer.id, {
            geojson: refreshed.geojson,
            mssqlWritebackPending: undefined,
            ...setLayerConnectionResult(latest, {
              syncedAt: new Date().toISOString(),
              error: null,
            }),
            metadata: reconcileMssqlWritebackMetadata(latest.metadata, refreshed),
          });
          const primaryKey = latest.metadata.mssqlPrimaryKey;
          if (typeof primaryKey === "string") {
            rememberMssqlLoadedRows(layer.id, requestGeneration, primaryKey, refreshed.geojson);
          }
          setRefreshStatuses((current) => ({
            ...current,
            [layer.id]: {
              type: "success",
              message: t("layers.refreshedCount", {
                count: refreshed.feature_count.toLocaleString(),
              }),
            },
          }));
          scheduleStatusClear(layer.id);
          return;
        }
        if (isSqlQueryLayer(layer)) {
          // SQL query layers refresh by re-executing their stored DuckDB
          // statement against the current layers (the query layer itself is
          // excluded so it cannot shadow a source table name). Resolve the SQL
          // once from `metadata.sqlQuery` so policy checks and execution always
          // inspect the exact same statement.
          const state = useAppStore.getState();
          sqlResolvedAtStart = resolveSqlQueryLayerSql(layer, state.appParameters);
          if (sqlResolvedAtStart !== null) {
            sqlSourcesAtStart = snapshotSqlSources(layer, state.layers);
            // Apply the same local-only SQL policy to automatic interval /
            // load-time refreshes as reactive derivations so shared projects
            // cannot trigger unattended external reads in viewer mode.
            if (automatic && hasDisallowedAutomaticSqlAccess(sqlResolvedAtStart)) {
              throw new Error(t("appControls.errors.sqlRemoteDisallowed", { layer: layer.name }));
            }
          }
          const { geojson, featureCount } = await refreshSqlQueryLayer(
            layer,
            state.layers,
            state.appParameters,
            {
              automatic,
              resolvedSql: sqlResolvedAtStart ?? undefined,
            },
          );
          const latest = getCurrentRequestLayer();
          if (!latest) return;

          // Discard stale SQL refresh results only when the query's own
          // resolved SQL inputs changed while in flight, and clear the
          // in-progress status so "Refreshing..." never stays stuck.
          if (isSqlRefreshSuperseded()) {
            clearLayerRefreshStatus();
            return;
          }
          if (!canCommitRefreshResult(latest)) return;

          writeResult(latest, {
            geojson,
            ...setLayerConnectionResult(latest, {
              syncedAt: new Date().toISOString(),
              error: null,
            }),
            metadata: {
              ...latest.metadata,
              featureCount,
            },
          });

          setRefreshStatuses((current) => ({
            ...current,
            [layer.id]: {
              type: "success",
              message: t("layers.refreshedCount", {
                count: featureCount.toLocaleString(),
              }),
            },
          }));
          scheduleStatusClear(layer.id);
          return;
        }
        if (isIcebergLayer(layer)) {
          // Iceberg layers re-run their stored, row-capped scan. This is the
          // only path that re-reads the table: they are excluded from the
          // interval scheduling below, so `automatic` is never true here.
          const { geojson, featureCount, totalRows, truncated } = await refreshIcebergLayer(layer);
          const latest = getCurrentRequestLayer();
          if (!latest || !canCommitRefreshResult(latest)) return;

          updateLayer(layer.id, {
            geojson,
            ...setLayerConnectionResult(latest, {
              syncedAt: new Date().toISOString(),
              error: null,
            }),
            metadata: {
              ...latest.metadata,
              featureCount,
              icebergTotalRows: totalRows,
              icebergTruncated: truncated,
            },
          });

          setRefreshStatuses((current) => ({
            ...current,
            [layer.id]: {
              type: "success",
              message: truncated
                ? t("layers.refreshedTruncated", {
                    shown: featureCount.toLocaleString(),
                    total: totalRows.toLocaleString(),
                  })
                : t("layers.refreshedCount", {
                    count: featureCount.toLocaleString(),
                  }),
            },
          }));
          scheduleStatusClear(layer.id);
          return;
        }
        if (isLocalFileLayer(layer)) {
          // Local-file vector layers re-read their features from disk (the same
          // conversion the import ran) rather than fetching a URL.
          const { geojson, featureCount } = await reloadLocalFileLayer(layer, t);
          const latest = getCurrentRequestLayer();
          if (!latest || !canCommitRefreshResult(latest)) return;

          writeResult(latest, {
            geojson,
            ...setLayerConnectionResult(latest, {
              syncedAt: new Date().toISOString(),
              error: null,
            }),
            metadata: {
              ...latest.metadata,
              featureCount,
            },
          });

          setRefreshStatuses((current) => ({
            ...current,
            [layer.id]: {
              type: "success",
              message: t("layers.refreshedCount", {
                count: featureCount.toLocaleString(),
              }),
            },
          }));
          scheduleStatusClear(layer.id);
          return;
        }
        if (isTileRefreshLayer(layer)) {
          const latest = getCurrentRequestLayer();
          if (!latest || !canCommitRefreshResult(latest)) return;

          const currentRev = normalizeSourceReloadRevision(latest.metadata.sourceReloadRevision);
          const issuedKey = `${requestGeneration}:${layer.id}`;
          const lastIssued = lastIssuedReloadRevisionRef.current.get(issuedKey) ?? 0;
          const baseRev = Math.max(currentRev, lastIssued);
          const nextRev = nextSourceReloadRevision(baseRev);
          lastIssuedReloadRevisionRef.current.set(issuedKey, nextRev);

          const requestedAtMs = Date.now();
          const requestedAt = new Date(requestedAtMs).toISOString();
          tileReloadBaselineAtRef.current.set(issuedKey, requestedAtMs);
          tileReloadRequestedAtRef.current = {
            ...tileReloadRequestedAtRef.current,
            [layer.id]: requestedAt,
          };
          setTileReloadRequestedAt((current) => ({
            ...current,
            [layer.id]: requestedAt,
          }));

          // Scheduling a tile reload does not wait for MapLibre's HTTP tile
          // fetches, so keep the timestamp in transient UI state instead of
          // persisting it or marking a clean project dirty / polluting undo.
          runQuietly(() => {
            updateLayer(layer.id, {
              metadata: {
                ...latest.metadata,
                sourceReloadRevision: nextRev,
              },
            });
          });

          setRefreshStatuses((current) => ({
            ...current,
            [layer.id]: {
              type: "info",
              message: t("layers.tileReloadRequested"),
            },
          }));
          scheduleStatusClear(layer.id);
          return;
        }
        if (isVectorControlRefreshLayer(layer)) {
          // A layer whose restore failed stays in the project but never made it
          // into the control, so reloadLayer cannot find it. Replaying it is
          // what brings such a layer back once the source is reachable again,
          // which is why refresh (manual and automatic) tries that second.
          const info =
            (await reloadVectorControlLayer(layer.id)) ??
            (await replayVectorControlLayerById(layer.id, {
              canCommit: () => {
                const live = getCurrentRequestLayer();
                return Boolean(live && canCommitSilently(live));
              },
            }));
          const latest = getCurrentRequestLayer();
          if (!latest || !canCommitRefreshResult(latest)) return;
          if (!info) {
            // The control is unavailable (panel never opened, or torn down
            // and not yet replayed) or the replay above did not succeed.
            // Automatic ticks fire on a timer the user didn't initiate, so
            // skip silently and clear the transient note instead of surfacing
            // an error every interval until the control comes back.
            if (automatic) {
              clearLayerRefreshStatus();
              return;
            }
            throw new Error(t("layers.refreshVectorControlError"));
          }
          // reloadLayer fires `layerupdated`, which drives
          // syncVectorLayersToStore to persist the refreshed featureCount (and
          // bounds) into the store. We keep metadata untouched here so we do not
          // clobber synced values, but drop any cached attribute-table `geojson`
          // snapshot on a tiles-mode layer so open tables reload fresh rows.
          const featureCount = typeof info.featureCount === "number" ? info.featureCount : null;
          writeResult(latest, {
            ...setLayerConnectionResult(latest, {
              syncedAt: new Date().toISOString(),
              error: null,
            }),
            ...(latest.type === "vector-tiles" && latest.geojson ? { geojson: undefined } : {}),
          });
          setRefreshStatuses((current) => ({
            ...current,
            [layer.id]: {
              type: "success",
              message:
                featureCount === null
                  ? t("layers.refreshed")
                  : t("layers.refreshedCount", {
                      count: featureCount.toLocaleString(),
                    }),
            },
          }));
          scheduleStatusClear(layer.id);
          return;
        }
        const {
          geojson,
          featureCount,
          metadata: refreshedMetadata,
        } = await refreshGeoJsonLayer(layer, {
          automatic: !userAsked,
          signal: abortController.signal,
          canCommit: () => {
            const live = getCurrentRequestLayer();
            return Boolean(live && canCommitSilently(live));
          },
        });
        const latest = getCurrentRequestLayer();
        if (!latest || !canCommitRefreshResult(latest)) return;

        // On opening, the project loads a linked file too. If that answered first, what counts is
        // whether the layer had features when this load started.
        const replacingFetched = isFetchedGeoJson(latest.geojson);
        writeResult(
          replacingFetched ? layer : latest,
          {
            geojson,
            ...setLayerConnectionResult(latest, {
              syncedAt: new Date().toISOString(),
              error: null,
            }),
            metadata: {
              ...latest.metadata,
              featureCount,
              // Source kinds whose refresh recomputes more than the count (an OGC
              // API - Features layer's numberMatched/truncated, a delimited-text
              // layer's columns) patch it here.
              ...refreshedMetadata,
            },
          },
          replacingFetched,
        );

        setRefreshStatuses((current) => ({
          ...current,
          [layer.id]: {
            type: "success",
            message: t("layers.refreshedCount", {
              count: featureCount.toLocaleString(),
            }),
          },
        }));
        scheduleStatusClear(layer.id);
      } catch (error) {
        if (abortController.signal.aborted) {
          if (ownsLayerStatus()) clearLayerRefreshStatus();
          return;
        }
        const latest = getCurrentRequestLayer();
        if (!latest) return;
        if (isSqlRefreshSuperseded()) {
          clearLayerRefreshStatus();
          return;
        }
        if (automatic && !isLiveLayerVisible(latest)) {
          clearLayerRefreshStatus();
          return;
        }
        const message =
          error instanceof MssqlReconnectRequiredError
            ? t("layers.saveEditsMssqlNoConnection")
            : error instanceof Error
              ? error.message
              : t("layers.refreshError");
        const replacingFetched = isFetchedGeoJson(latest.geojson);
        writeResult(
          replacingFetched ? layer : latest,
          getRefreshFailureLayerPatch(
            latest,
            message,
            mssqlRecoveryRefresh,
            isLayerRefreshBlockedByLiveEdits(latest),
          ),
          replacingFetched,
        );
        setRefreshStatuses((current) => ({
          ...current,
          [layer.id]: {
            type: "error",
            message,
          },
        }));
        scheduleStatusClear(layer.id);
      } finally {
        refreshingLayerIdsRef.current.delete(requestKey);
        inFlightControllersRef.current.delete(requestKey);
      }
    },
    [clearRefreshStatusTimer, scheduleStatusClear, setBlockedByEditsStatus, t, updateLayer],
  );

  // Read through a ref inside interval callbacks so long-lived timers never
  // capture a stale handleRefreshLayer closure.
  const handleRefreshLayerRef = useRef(handleRefreshLayer);
  useEffect(() => {
    handleRefreshLayerRef.current = handleRefreshLayer;
  }, [handleRefreshLayer]);

  useEffect(() => {
    if (observedWfsGenerationRef.current !== projectGeneration) {
      observedWfsGenerationRef.current = projectGeneration;
      observedWfsSourceUrlsRef.current.clear();
      for (const timer of refreshStatusTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      refreshStatusTimersRef.current.clear();
      activeStatusOwnerRef.current.clear();
      tileReloadRequestedAtRef.current = {};
      setTileReloadRequestedAt({});
      setRefreshStatuses({});
      const generationPrefix = `${projectGeneration}:`;
      for (const requestKey of refreshingLayerIdsRef.current) {
        if (!requestKey.startsWith(generationPrefix)) {
          refreshingLayerIdsRef.current.delete(requestKey);
        }
      }
      for (const issuedKey of lastIssuedReloadRevisionRef.current.keys()) {
        if (!issuedKey.startsWith(generationPrefix)) {
          lastIssuedReloadRevisionRef.current.delete(issuedKey);
        }
      }
      for (const baselineKey of tileReloadBaselineAtRef.current.keys()) {
        if (!baselineKey.startsWith(generationPrefix)) {
          tileReloadBaselineAtRef.current.delete(baselineKey);
        }
      }
      for (const [key, entry] of inFlightControllersRef.current) {
        if (entry.generation !== projectGeneration) {
          entry.controller.abort();
          inFlightControllersRef.current.delete(key);
        }
      }
    }
    // Only WFS layers are observed: a removed layer, or one that stopped being
    // a WFS layer, is forgotten.
    const wfsIds = new Set(wfsLayers.map((layer) => layer.id));
    for (const id of observedWfsSourceUrlsRef.current.keys()) {
      if (!wfsIds.has(id)) observedWfsSourceUrlsRef.current.delete(id);
    }
    for (const { id, url, hasGeojson } of wfsLayers) {
      const alreadyObserved = observedWfsSourceUrlsRef.current.has(id);
      if (alreadyObserved && observedWfsSourceUrlsRef.current.get(id) === url) {
        continue;
      }
      observedWfsSourceUrlsRef.current.set(id, url);
      // A hydrated layer present at first observation needs no bootstrap. Once
      // observed, a changed URL must refresh even if old features are still set.
      if (hasGeojson && !alreadyObserved) continue;
      if (typeof url !== "string") continue;
      let requestUrl: URL;
      try {
        requestUrl = new URL(url);
      } catch {
        continue;
      }
      if (requestUrl.protocol !== "http:" && requestUrl.protocol !== "https:") continue;
      const layer = currentLayer(id);
      // A changed URL is the user's edit. The first load of a layer without features is not.
      if (layer) void handleRefreshLayerRef.current(layer, false, alreadyObserved);
    }
  }, [wfsLayers, projectGeneration]);

  // Drop the status notes (and their fade timers) and abort in-flight requests
  // for layers that were removed.
  useEffect(() => {
    const currentIds = new Set(layerIds);
    for (const id of refreshStatusTimersRef.current.keys()) {
      if (!currentIds.has(id)) clearRefreshStatusTimer(id);
    }
    for (const id of activeStatusOwnerRef.current.keys()) {
      if (!currentIds.has(id)) activeStatusOwnerRef.current.delete(id);
    }
    for (const issuedKey of lastIssuedReloadRevisionRef.current.keys()) {
      const layerId = issuedKey.slice(issuedKey.indexOf(":") + 1);
      if (!currentIds.has(layerId)) lastIssuedReloadRevisionRef.current.delete(issuedKey);
    }
    for (const baselineKey of tileReloadBaselineAtRef.current.keys()) {
      const layerId = baselineKey.slice(baselineKey.indexOf(":") + 1);
      if (!currentIds.has(layerId)) tileReloadBaselineAtRef.current.delete(baselineKey);
    }
    for (const [key, entry] of inFlightControllersRef.current) {
      if (!currentIds.has(entry.layerId)) {
        entry.controller.abort();
        inFlightControllersRef.current.delete(key);
      }
    }
    setRefreshStatuses((current) => {
      let changed = false;
      const next = { ...current };
      for (const id of Object.keys(next)) {
        if (!currentIds.has(id)) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : current;
    });
    setTileReloadRequestedAt((current) => {
      let changed = false;
      const next = { ...current };
      for (const id of Object.keys(next)) {
        if (!currentIds.has(id)) {
          delete next[id];
          changed = true;
        }
      }
      if (changed) tileReloadRequestedAtRef.current = next;
      return changed ? next : current;
    });
  }, [clearRefreshStatusTimer, layerIds]);

  useEffect(() => {
    const activeLayerIds = new Set<string>();

    for (const { id: layerId, intervalMs } of activeAutoRefreshLayers) {
      activeLayerIds.add(layerId);
      const existing = refreshTimersRef.current.get(layerId);
      if (existing?.generation === projectGeneration && existing.intervalMs === intervalMs) {
        continue;
      }

      const baselineKey = `${projectGeneration}:${layerId}`;
      const liveLayer = currentLayer(layerId);
      if (
        liveLayer &&
        isTileRefreshLayer(liveLayer) &&
        !tileReloadBaselineAtRef.current.has(baselineKey)
      ) {
        tileReloadBaselineAtRef.current.set(baselineKey, Date.now());
      }

      if (existing) window.clearInterval(existing.timer);
      const timer = window.setInterval(() => {
        if (document.hidden) return;
        const latest = currentLayer(layerId);
        if (!latest) return;
        if (!isLiveLayerVisible(latest)) return;
        if (isLayerRefreshBlockedByLiveEdits(latest)) return;

        const latestConfig = getLayerRefreshConfig(latest);
        if (!latestConfig.enabled || !isRefreshableLayer(latest)) return;
        if (!supportsAutoRefresh(latest)) return;
        if (isTileRefreshLayer(latest)) {
          const lastRequested = tileReloadRequestedAtRef.current[layerId];
          const lastRequestedMs = lastRequested ? new Date(lastRequested).getTime() : Number.NaN;
          if (
            Number.isFinite(lastRequestedMs) &&
            Date.now() - lastRequestedMs < latestConfig.intervalMs
          ) {
            return;
          }
        }
        void handleRefreshLayerRef.current(latest, true);
      }, intervalMs);

      refreshTimersRef.current.set(layerId, {
        generation: projectGeneration,
        intervalMs,
        timer,
      });
    }

    for (const [id, entry] of refreshTimersRef.current) {
      if (activeLayerIds.has(id)) continue;
      window.clearInterval(entry.timer);
      refreshTimersRef.current.delete(id);
      tileReloadBaselineAtRef.current.delete(`${entry.generation}:${id}`);
      for (const [key, inflight] of inFlightControllersRef.current) {
        if (inflight.layerId === id && inflight.automatic) {
          inflight.controller.abort();
          inFlightControllersRef.current.delete(key);
        }
      }
    }
  }, [activeAutoRefreshLayers, projectGeneration]);

  // Timers pause while the tab is hidden. On return, immediately catch up any
  // visible connection whose last successful sync is older than its configured cadence.
  useEffect(() => {
    const catchUp = (isInitialMount: boolean) => {
      if (document.hidden) return;
      const now = Date.now();
      for (const layer of useAppStore.getState().layers) {
        const config = getLayerRefreshConfig(layer);
        if (!config.enabled || !isRefreshableLayer(layer) || !supportsAutoRefresh(layer)) continue;
        if (!isLiveLayerVisible(layer) || isLayerRefreshBlockedByLiveEdits(layer)) continue;
        if (isTileRefreshLayer(layer)) {
          const baselineKey = `${projectGeneration}:${layer.id}`;
          // MapLibre/Cesium fetch fresh tiles on initial mount; seed the baseline
          // so returning to the tab before one interval elapses does not fire early.
          if (isInitialMount) {
            if (!tileReloadBaselineAtRef.current.has(baselineKey)) {
              tileReloadBaselineAtRef.current.set(baselineKey, now);
            }
            continue;
          }
          const lastRequested = tileReloadRequestedAtRef.current[layer.id];
          const parsedRequested = lastRequested ? new Date(lastRequested).getTime() : Number.NaN;
          const lastMs = Number.isFinite(parsedRequested)
            ? parsedRequested
            : (tileReloadBaselineAtRef.current.get(baselineKey) ?? now);
          if (now - lastMs >= config.intervalMs) {
            void handleRefreshLayerRef.current(layer, true);
          }
          continue;
        }
        const lastSynced = layer.connection?.lastSyncedAt
          ? new Date(layer.connection.lastSyncedAt).getTime()
          : 0;
        if (!Number.isFinite(lastSynced) || now - lastSynced >= config.intervalMs) {
          void handleRefreshLayerRef.current(layer, true);
        }
      }
    };
    const onVisibilityChange = () => catchUp(false);
    document.addEventListener("visibilitychange", onVisibilityChange);
    catchUp(true);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [projectGeneration]);

  // Watch-mode lifecycle: for each local-file layer with watch enabled, register
  // a debounced filesystem watcher that reloads the layer when the file changes.
  // Only runs on the desktop host (the browser cannot watch a local path).
  useEffect(() => {
    if (!isTauri()) return;
    const activeLayerIds = new Set<string>();

    for (const layer of watchedLayers) {
      const { path } = layer;
      activeLayerIds.add(layer.id);
      const existing = watchUnsubsRef.current.get(layer.id);
      // Already watching this exact path (or a start is in flight for it).
      if (existing?.path === path) continue;
      if (existing) existing.unwatch();

      // `watch()` resolves asynchronously; the effect may re-run or unmount
      // before it does. Record a placeholder whose `unwatch` flips `cancelled`
      // so a watcher that lands after teardown is torn down immediately, and so
      // a concurrent effect run sees the path as already handled.
      let cancelled = false;
      watchUnsubsRef.current.set(layer.id, {
        path,
        unwatch: () => {
          cancelled = true;
        },
      });

      // The stock fs-plugin `watch()` is subject to the fs runtime scope, so it
      // only covers paths granted this session via a picker/drag-drop (persisted
      // by tauri-plugin-persisted-scope) — the common case for a file the user
      // just added. Unlike "Reload from disk" (which falls back to the
      // scope-bypassing `read_local_file` command), watching a project-reopened
      // path that was never picked on this install can be scope-denied; that
      // surfaces as the `watchError` status below rather than silently doing
      // nothing. A scope-bypassing Rust watcher would be the follow-up if that
      // case proves common.
      void import("@tauri-apps/plugin-fs")
        .then(({ watch }) =>
          watch(
            path,
            () => {
              const latest = currentLayer(layer.id);
              if (!latest || !getLayerWatchConfig(latest).enabled) return;
              void handleRefreshLayerRef.current(latest, true);
            },
            // Debounce a burst of write events (a rewrite is rarely one event)
            // into a single reload.
            { delayMs: 400 },
          ),
        )
        .then((unwatch) => {
          if (cancelled) {
            unwatch();
            return;
          }
          watchUnsubsRef.current.set(layer.id, { path, unwatch });
        })
        .catch((error) => {
          // Only act if this attempt is still the live one. If it was cancelled
          // (watch toggled off, or off-then-on so a newer attempt now owns this
          // layer id), deleting the map entry would drop the newer attempt's
          // watcher and show a spurious error while watching is actually active.
          if (cancelled) return;
          watchUnsubsRef.current.delete(layer.id);
          console.warn(`[GeoLibre] Could not watch "${path}" for changes.`, error);
          setRefreshStatuses((current) => ({
            ...current,
            [layer.id]: {
              type: "error",
              message: t("layers.watchError"),
            },
          }));
          scheduleStatusClear(layer.id);
        });
    }

    for (const [id, entry] of watchUnsubsRef.current) {
      if (activeLayerIds.has(id)) continue;
      entry.unwatch();
      watchUnsubsRef.current.delete(id);
    }
  }, [watchedLayers, scheduleStatusClear, t]);

  useEffect(() => {
    const watchers = watchUnsubsRef.current;
    const refreshTimers = refreshTimersRef.current;
    const refreshStatusTimers = refreshStatusTimersRef.current;
    const inFlightControllers = inFlightControllersRef.current;
    const activeStatusOwners = activeStatusOwnerRef.current;
    const lastIssuedReloadRevisions = lastIssuedReloadRevisionRef.current;
    const tileReloadBaselines = tileReloadBaselineAtRef.current;
    return () => {
      for (const entry of watchers.values()) {
        entry.unwatch();
      }
      watchers.clear();
      for (const entry of refreshTimers.values()) {
        window.clearInterval(entry.timer);
      }
      refreshTimers.clear();
      for (const timer of refreshStatusTimers.values()) {
        window.clearTimeout(timer);
      }
      refreshStatusTimers.clear();
      for (const entry of inFlightControllers.values()) {
        entry.controller.abort();
      }
      inFlightControllers.clear();
      activeStatusOwners.clear();
      lastIssuedReloadRevisions.clear();
      tileReloadBaselines.clear();
    };
  }, []);

  const setRefreshInterval = useCallback(
    (layer: GeoLibreLayer, intervalMs: number) => {
      // Read the latest layer from the store so a concurrent refresh's
      // metadata (e.g. featureCount) is not overwritten by a stale snapshot.
      const latest =
        useAppStore.getState().layers.find((candidate) => candidate.id === layer.id) ?? layer;
      updateLayer(
        layer.id,
        setLayerRefreshConfig(latest, {
          enabled: intervalMs > 0,
          intervalMs,
        }),
      );
    },
    [updateLayer],
  );

  const setRefreshFailurePolicy = useCallback(
    (layer: GeoLibreLayer, onFailure: "keep-last" | "clear") => {
      const latest =
        useAppStore.getState().layers.find((candidate) => candidate.id === layer.id) ?? layer;
      const config = getLayerRefreshConfig(latest);
      updateLayer(layer.id, {
        ...setLayerRefreshConfig(latest, config),
        connection: {
          layerId: layer.id,
          interval: config.enabled ? config.intervalMs / 1000 : null,
          lastSyncedAt: latest.connection?.lastSyncedAt ?? null,
          lastError: latest.connection?.lastError ?? null,
          onFailure,
        },
      });
    },
    [updateLayer],
  );

  const toggleWatchLayer = useCallback(
    (layer: GeoLibreLayer, enabled: boolean) => {
      // Read the latest layer so a concurrent reload's metadata is not
      // overwritten by a stale snapshot (mirrors setRefreshInterval).
      const latest =
        useAppStore.getState().layers.find((candidate) => candidate.id === layer.id) ?? layer;
      updateLayer(layer.id, setLayerWatchConfig(latest, enabled));
    },
    [updateLayer],
  );

  return {
    refreshStatuses,
    tileReloadRequestedAt,
    setRefreshStatuses,
    clearRefreshStatusTimer,
    scheduleStatusClear,
    handleRefreshLayer,
    setRefreshInterval,
    setRefreshFailurePolicy,
    toggleWatchLayer,
    markMssqlRefreshRequired,
  };
}

/** The refresh state and handlers {@link useLayerRefresh} returns. */
export type LayerRefresh = ReturnType<typeof useLayerRefresh>;
