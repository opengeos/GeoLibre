import { useAppStore, withoutHistory } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { useCallback, useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { notify } from "../../lib/notify";
import {
  abortAllWarehouseLayerRequests,
  abortWarehouseLayerRequest,
  beginWarehouseLayerRequest,
  buildWarehouseErrorMetadata,
  buildWarehouseSuccessMetadata,
  clearAllWarehouseSessionTokens,
  clearWarehouseAutoRefreshApprovals,
  getWarehouseSessionStateVersion,
  getWarehouseSessionToken,
  isCurrentWarehouseLayerRequest,
  isValidWarehouseEndpointUrl,
  isWarehouseAutoRefreshApproved,
  parseWarehouseMetadata,
  pruneWarehouseAutoRefreshApprovals,
  pruneWarehouseSessionTokens,
  runHttpWarehousePushdown,
  subscribeWarehouseSessionState,
  viewportBoundsToWarehouseBBox,
  warehouseAutoRefreshFingerprint,
} from "../../lib/warehouse-client";

const VIEWPORT_DEBOUNCE_MS = 350;

/**
 * Keeps warehouse pushdown layers with `autoViewportRefresh` synchronized with
 * the active map viewport.
 *
 * - Only refreshes layers whose auto-refresh was explicitly approved in this
 *   session (preventing unsolicited outbound SQL POSTs from untrusted opened
 *   project files).
 * - Shares per-layer in-flight request ownership with manual refreshes so
 *   overlapping manual/automatic requests never overwrite newer results.
 * - Clears in-memory session tokens only on project switch (not on single-layer
 *   delete) so Undo restores authenticated layers seamlessly, while origin-bound
 *   token lookup ensures a modified endpoint URL can never receive another host's
 *   bearer token.
 * - Re-queries on camera idle and whenever a warehouse layer becomes both
 *   visible and session-approved (unhide or post-reopen approval).
 */
export function useWarehousePushdown(
  mapControllerRef: RefObject<MapEngine | null>,
  mapReadyGeneration: number,
): void {
  const { t } = useTranslation();
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectGeneration = useAppStore((s) => s.projectGeneration);
  const prevProjectGenRef = useRef(projectGeneration);
  const sessionStateVersion = useSyncExternalStore(
    subscribeWarehouseSessionState,
    getWarehouseSessionStateVersion,
    getWarehouseSessionStateVersion,
  );

  // Unified key of layers eligible for immediate automatic refresh (visible +
  // autoViewportRefresh + session-approved). Combining visibility and approval
  // into one transition tracker avoids firing duplicate queries when unhiding
  // an already-approved layer.
  const selectActiveAutoRefreshKey = useCallback(
    (s: ReturnType<typeof useAppStore.getState>) => {
      void sessionStateVersion;
      return s.layers
        .filter((layer) => {
          if (!layer.visible) return false;
          const meta = parseWarehouseMetadata(layer.metadata);
          return Boolean(
            meta && meta.autoViewportRefresh && isWarehouseAutoRefreshApproved(layer.id, meta),
          );
        })
        .map((layer) => layer.id)
        .join("\0");
    },
    [sessionStateVersion],
  );
  const activeAutoRefreshKey = useAppStore(selectActiveAutoRefreshKey);
  const prevActiveKeyRef = useRef(activeAutoRefreshKey);
  const pendingActiveIdsRef = useRef<Set<string>>(new Set());

  const layerIdsKey = useAppStore((s) => s.layers.map((layer) => layer.id).join("\0"));

  // Cancel any in-flight request when its layer is deleted (without clearing
  // its session token so Undo can still restore authenticated layers).
  useEffect(() => {
    const knownLayerIds = new Set(useAppStore.getState().layers.map((layer) => layer.id));
    abortAllWarehouseLayerRequests(knownLayerIds);
  }, [layerIdsKey]);

  // Prune session tokens & approvals on project switch, preserving entries for
  // layers that remain in the same project (e.g. collaboration snapshots).
  useEffect(() => {
    if (prevProjectGenRef.current !== projectGeneration) {
      prevProjectGenRef.current = projectGeneration;
      const retainedIds = new Set(useAppStore.getState().layers.map((layer) => layer.id));
      abortAllWarehouseLayerRequests(retainedIds);
      if (retainedIds.size === 0) {
        clearAllWarehouseSessionTokens();
        clearWarehouseAutoRefreshApprovals();
      } else {
        pruneWarehouseSessionTokens(retainedIds);
        pruneWarehouseAutoRefreshApprovals(retainedIds);
      }
    }
  }, [projectGeneration]);

  const refreshLayers = useCallback(
    (onlyLayerIds?: ReadonlySet<string>): boolean => {
      const engine = mapControllerRef.current;
      if (!engine) return false;
      const bounds = engine.getViewBounds();
      if (!bounds) return false;
      const bbox = viewportBoundsToWarehouseBBox(bounds);
      const zoom = engine.readView().zoom;
      const storeState = useAppStore.getState();
      const requestProjectGen = storeState.projectGeneration;
      const { layers } = storeState;

      for (const layer of layers) {
        if (!layer.visible) continue;
        if (onlyLayerIds && !onlyLayerIds.has(layer.id)) continue;
        const meta = parseWarehouseMetadata(layer.metadata);
        if (!meta || !meta.autoViewportRefresh) continue;
        if (!meta.config.endpointUrl || !isValidWarehouseEndpointUrl(meta.config.endpointUrl)) {
          continue;
        }
        if (!isWarehouseAutoRefreshApproved(layer.id, meta)) continue;

        const layerId = layer.id;
        const requestQueryFingerprint = warehouseAutoRefreshFingerprint(meta);
        const { controller, isTimedOut, release } = beginWarehouseLayerRequest(layerId);

        void runHttpWarehousePushdown(
          meta.config,
          {
            bbox,
            zoom,
            mode: meta.mode,
            limit: meta.limit,
            ...(meta.metricColumn ? { metricColumn: meta.metricColumn } : {}),
            ...(meta.aggregation ? { aggregation: meta.aggregation } : {}),
          },
          {
            bearerToken: getWarehouseSessionToken(layerId, meta.config.endpointUrl),
            signal: controller.signal,
          },
        )
          .then((result) => {
            if (!isCurrentWarehouseLayerRequest(layerId, controller)) return;
            const latestState = useAppStore.getState();
            if (latestState.projectGeneration !== requestProjectGen) return;
            const currentLayer = latestState.layers.find((candidate) => candidate.id === layerId);
            if (!currentLayer) return;
            const currentMeta = parseWarehouseMetadata(currentLayer.metadata);
            if (
              !currentMeta ||
              warehouseAutoRefreshFingerprint(currentMeta) !== requestQueryFingerprint
            ) {
              return;
            }
            withoutHistory(() => {
              useAppStore.getState().updateLayer(layerId, {
                geojson: result.geojson,
                geoarrow: result.geoarrow ?? undefined,
                source: { ...currentLayer.source, type: "geojson", data: result.geojson },
                metadata: {
                  ...currentLayer.metadata,
                  warehousePushdown: buildWarehouseSuccessMetadata(currentMeta, result),
                },
              });
            });
          })
          .catch((err) => {
            if (!isCurrentWarehouseLayerRequest(layerId, controller)) return;
            const latestState = useAppStore.getState();
            if (latestState.projectGeneration !== requestProjectGen) return;
            const message = isTimedOut()
              ? t("addData.warehouse.errorTimeout")
              : err instanceof Error
                ? err.message
                : String(err);
            const currentLayer = latestState.layers.find((candidate) => candidate.id === layerId);
            if (currentLayer) {
              const currentMeta = parseWarehouseMetadata(currentLayer.metadata);
              if (
                !currentMeta ||
                warehouseAutoRefreshFingerprint(currentMeta) !== requestQueryFingerprint
              ) {
                return;
              }
              const nextMeta = buildWarehouseErrorMetadata(currentMeta, message);
              withoutHistory(() => {
                useAppStore.getState().updateLayer(layerId, {
                  metadata: {
                    ...currentLayer.metadata,
                    warehousePushdown: nextMeta,
                  },
                });
              });
              notify.warning(t("addData.warehouse.refreshFailed", { name: currentLayer.name }), {
                description: nextMeta.lastError ?? message,
                dedupeKey: `warehouse-refresh:${layerId}`,
              });
            }
          })
          .finally(() => {
            release();
          });
      }
      return true;
    },
    [mapControllerRef, t],
  );

  // Refresh any warehouse layer that just transitioned into active auto-refresh
  // (either hidden -> visible for an approved layer, or unapproved -> approved
  // for a visible layer). If the map engine or view bounds are not ready yet,
  // retain those layer ids in `pendingActiveIdsRef` and flush once ready.
  useEffect(() => {
    const prevIds = new Set(prevActiveKeyRef.current ? prevActiveKeyRef.current.split("\0") : []);
    const currentIds = new Set(activeAutoRefreshKey ? activeAutoRefreshKey.split("\0") : []);
    prevActiveKeyRef.current = activeAutoRefreshKey;
    for (const id of [...pendingActiveIdsRef.current]) {
      if (!currentIds.has(id)) pendingActiveIdsRef.current.delete(id);
    }
    const toRefresh = new Set<string>(pendingActiveIdsRef.current);
    for (const id of currentIds) {
      if (id && !prevIds.has(id)) toRefresh.add(id);
    }
    if (toRefresh.size === 0) return;
    if (refreshLayers(toRefresh)) {
      pendingActiveIdsRef.current.clear();
    } else {
      for (const id of toRefresh) pendingActiveIdsRef.current.add(id);
    }
  }, [activeAutoRefreshKey, refreshLayers]);

  useEffect(() => {
    const engine = mapControllerRef.current;
    if (!engine) return;

    if (pendingActiveIdsRef.current.size > 0) {
      if (refreshLayers(new Set(pendingActiveIdsRef.current))) {
        pendingActiveIdsRef.current.clear();
      }
    }

    const scheduleRefresh = () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (refreshLayers()) {
          pendingActiveIdsRef.current.clear();
        }
      }, VIEWPORT_DEBOUNCE_MS);
    };

    const unsubscribe = engine.onCameraIdle(scheduleRefresh);
    return () => {
      unsubscribe();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      for (const layer of useAppStore.getState().layers) {
        if (layer.metadata?.warehousePushdown) {
          abortWarehouseLayerRequest(layer.id);
        }
      }
    };
  }, [mapControllerRef, mapReadyGeneration, projectGeneration, refreshLayers]);
}
