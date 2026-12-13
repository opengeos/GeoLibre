import { useAppStore, withoutHistory } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { useCallback, useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { notify } from "../../lib/notify";
import {
  buildWarehouseErrorMetadata,
  buildWarehouseSuccessMetadata,
  clearAllWarehouseSessionTokens,
  clearWarehouseAutoRefreshApprovals,
  getWarehouseSessionStateVersion,
  getWarehouseSessionToken,
  isValidWarehouseEndpointUrl,
  isWarehouseAutoRefreshApproved,
  parseWarehouseMetadata,
  pruneWarehouseAutoRefreshApprovals,
  pruneWarehouseSessionTokens,
  runHttpWarehousePushdown,
  subscribeWarehouseSessionState,
  viewportBoundsToWarehouseBBox,
} from "../../lib/warehouse-client";

const VIEWPORT_DEBOUNCE_MS = 350;

/**
 * Keeps warehouse pushdown layers with `autoViewportRefresh` synchronized with
 * the active map viewport.
 *
 * - Only refreshes layers whose auto-refresh was explicitly approved in this
 *   session (preventing unsolicited outbound SQL POSTs from untrusted opened
 *   project files).
 * - Clears in-memory session tokens only on project switch (not on single-layer
 *   delete) so Undo restores authenticated layers seamlessly, while origin-bound
 *   token lookup ensures a modified endpoint URL can never receive another host's
 *   bearer token.
 * - Re-queries both on camera idle and when a hidden warehouse layer becomes
 *   visible again.
 */
export function useWarehousePushdown(
  mapControllerRef: RefObject<MapEngine | null>,
  mapReadyGeneration: number,
): void {
  const { t } = useTranslation();
  const inflightRef = useRef<Map<string, AbortController>>(new Map());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectGeneration = useAppStore((s) => s.projectGeneration);
  const prevProjectGenRef = useRef(projectGeneration);
  const sessionStateVersion = useSyncExternalStore(
    subscribeWarehouseSessionState,
    getWarehouseSessionStateVersion,
    getWarehouseSessionStateVersion,
  );

  // Track visibility transitions of warehouse layers so unhiding triggers a refresh.
  const visibleWarehouseKey = useAppStore((s) =>
    s.layers
      .filter((layer) => layer.visible && Boolean(layer.metadata?.warehousePushdown))
      .map((layer) => layer.id)
      .join("\0"),
  );
  const prevVisibleKeyRef = useRef(visibleWarehouseKey);

  // Track which visible warehouse layers are approved for auto-refresh so
  // approving a persisted layer after project reopen immediately triggers a sync.
  const selectApprovedAutoRefreshKey = useCallback(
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
  const approvedAutoRefreshKey = useAppStore(selectApprovedAutoRefreshKey);
  const prevApprovedKeyRef = useRef(approvedAutoRefreshKey);

  const layerIdsKey = useAppStore((s) => s.layers.map((layer) => layer.id).join("\0"));

  // Cancel any in-flight request when its layer is deleted (without clearing
  // its session token so Undo can still restore authenticated layers).
  useEffect(() => {
    const knownLayerIds = new Set(useAppStore.getState().layers.map((layer) => layer.id));
    for (const [layerId, controller] of inflightRef.current.entries()) {
      if (!knownLayerIds.has(layerId)) {
        controller.abort();
        inflightRef.current.delete(layerId);
      }
    }
  }, [layerIdsKey]);

  // Prune session tokens & approvals on project switch, preserving entries for
  // layers that remain in the same project (e.g. collaboration snapshots).
  useEffect(() => {
    if (prevProjectGenRef.current !== projectGeneration) {
      prevProjectGenRef.current = projectGeneration;
      const retainedIds = new Set(useAppStore.getState().layers.map((layer) => layer.id));
      for (const [layerId, controller] of inflightRef.current.entries()) {
        if (!retainedIds.has(layerId)) {
          controller.abort();
          inflightRef.current.delete(layerId);
        }
      }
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
    (onlyLayerIds?: ReadonlySet<string>) => {
      const engine = mapControllerRef.current;
      if (!engine) return;
      const bounds = engine.getViewBounds();
      if (!bounds) return;
      const bbox = viewportBoundsToWarehouseBBox(bounds);
      const zoom = engine.readView().zoom;
      const { layers } = useAppStore.getState();

      for (const layer of layers) {
        if (!layer.visible) continue;
        if (onlyLayerIds && !onlyLayerIds.has(layer.id)) continue;
        const meta = parseWarehouseMetadata(layer.metadata);
        if (!meta || !meta.autoViewportRefresh) continue;
        if (!meta.config.endpointUrl || !isValidWarehouseEndpointUrl(meta.config.endpointUrl)) {
          continue;
        }
        if (!isWarehouseAutoRefreshApproved(layer.id, meta)) continue;

        inflightRef.current.get(layer.id)?.abort();
        const controller = new AbortController();
        inflightRef.current.set(layer.id, controller);
        const layerId = layer.id;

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
            if (controller.signal.aborted) return;
            const currentLayer = useAppStore
              .getState()
              .layers.find((candidate) => candidate.id === layerId);
            if (!currentLayer) return;
            const currentMeta = parseWarehouseMetadata(currentLayer.metadata) ?? meta;
            withoutHistory(() => {
              useAppStore.getState().updateLayer(layerId, {
                geojson: result.geojson,
                ...(result.geoarrow ? { geoarrow: result.geoarrow } : {}),
                source: { ...currentLayer.source, type: "geojson", data: result.geojson },
                metadata: {
                  ...currentLayer.metadata,
                  warehousePushdown: buildWarehouseSuccessMetadata(currentMeta, result),
                },
              });
            });
          })
          .catch((err) => {
            if (controller.signal.aborted) return;
            const message = err instanceof Error ? err.message : String(err);
            const currentLayer = useAppStore
              .getState()
              .layers.find((candidate) => candidate.id === layerId);
            if (currentLayer) {
              const currentMeta = parseWarehouseMetadata(currentLayer.metadata) ?? meta;
              withoutHistory(() => {
                useAppStore.getState().updateLayer(layerId, {
                  metadata: {
                    ...currentLayer.metadata,
                    warehousePushdown: buildWarehouseErrorMetadata(currentMeta, message),
                  },
                });
              });
              notify.warning(t("addData.warehouse.refreshFailed", { name: currentLayer.name }), {
                description: message,
                dedupeKey: `warehouse-refresh:${layerId}`,
              });
            }
          })
          .finally(() => {
            if (inflightRef.current.get(layerId) === controller) {
              inflightRef.current.delete(layerId);
            }
          });
      }
    },
    [mapControllerRef, t],
  );

  // Refresh any warehouse layer that just transitioned from hidden -> visible.
  useEffect(() => {
    const prevIds = new Set(prevVisibleKeyRef.current ? prevVisibleKeyRef.current.split("\0") : []);
    prevVisibleKeyRef.current = visibleWarehouseKey;
    if (!visibleWarehouseKey) return;
    const newlyVisible = new Set(
      visibleWarehouseKey.split("\0").filter((id) => id && !prevIds.has(id)),
    );
    if (newlyVisible.size > 0) {
      refreshLayers(newlyVisible);
    }
  }, [visibleWarehouseKey, refreshLayers]);

  // Refresh any warehouse layer that just transitioned from unapproved -> approved.
  useEffect(() => {
    const prevIds = new Set(
      prevApprovedKeyRef.current ? prevApprovedKeyRef.current.split("\0") : [],
    );
    prevApprovedKeyRef.current = approvedAutoRefreshKey;
    if (!approvedAutoRefreshKey) return;
    const newlyApproved = new Set(
      approvedAutoRefreshKey.split("\0").filter((id) => id && !prevIds.has(id)),
    );
    if (newlyApproved.size > 0) {
      refreshLayers(newlyApproved);
    }
  }, [approvedAutoRefreshKey, refreshLayers]);

  useEffect(() => {
    const engine = mapControllerRef.current;
    if (!engine) return;
    const inflight = inflightRef.current;

    const scheduleRefresh = () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        refreshLayers();
      }, VIEWPORT_DEBOUNCE_MS);
    };

    const unsubscribe = engine.onCameraIdle(scheduleRefresh);
    return () => {
      unsubscribe();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      for (const controller of inflight.values()) {
        controller.abort();
      }
      inflight.clear();
    };
  }, [mapControllerRef, mapReadyGeneration, projectGeneration, refreshLayers]);
}
