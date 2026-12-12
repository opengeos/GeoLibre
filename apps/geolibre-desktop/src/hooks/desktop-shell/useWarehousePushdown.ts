import { useAppStore, withoutHistory } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { useEffect, useRef, type RefObject } from "react";
import {
  getWarehouseSessionToken,
  isValidWarehouseEndpointUrl,
  parseWarehouseMetadata,
  pruneWarehouseSessionTokens,
  runHttpWarehousePushdown,
  viewportBoundsToWarehouseBBox,
} from "../../lib/warehouse-client";

const VIEWPORT_DEBOUNCE_MS = 350;

/**
 * Keeps warehouse pushdown layers with `autoViewportRefresh` synchronized with
 * the active map viewport. Re-queries only when the camera settles, cancels any
 * superseded in-flight request, and updates features inside `withoutHistory` so
 * panning never pollutes undo history.
 */
export function useWarehousePushdown(
  mapControllerRef: RefObject<MapEngine | null>,
  mapReadyGeneration: number,
): void {
  const inflightRef = useRef<Map<string, AbortController>>(new Map());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectGeneration = useAppStore((s) => s.projectGeneration);
  const layerIdsKey = useAppStore((s) => s.layers.map((layer) => layer.id).join("\0"));

  // Release stale session tokens whenever a layer is removed (even while idle) or project changes.
  useEffect(() => {
    const knownLayerIds = new Set(useAppStore.getState().layers.map((layer) => layer.id));
    for (const [layerId, controller] of inflightRef.current.entries()) {
      if (!knownLayerIds.has(layerId)) {
        controller.abort();
        inflightRef.current.delete(layerId);
      }
    }
    pruneWarehouseSessionTokens(knownLayerIds);
  }, [projectGeneration, layerIdsKey]);

  useEffect(() => {
    const engine = mapControllerRef.current;
    if (!engine) return;

    const refreshAll = () => {
      const bounds = engine.getViewBounds();
      if (!bounds) return;
      const bbox = viewportBoundsToWarehouseBBox(bounds);
      const zoom = engine.readView().zoom;
      const { layers } = useAppStore.getState();

      for (const layer of layers) {
        if (!layer.visible) continue;
        const meta = parseWarehouseMetadata(layer.metadata);
        if (!meta || !meta.autoViewportRefresh) continue;
        if (!meta.config.endpointUrl || !isValidWarehouseEndpointUrl(meta.config.endpointUrl)) {
          continue;
        }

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
            bearerToken: getWarehouseSessionToken(layerId),
            signal: controller.signal,
          },
        )
          .then((result) => {
            if (controller.signal.aborted) return;
            const currentLayer = useAppStore
              .getState()
              .layers.find((candidate) => candidate.id === layerId);
            if (!currentLayer) return;
            withoutHistory(() => {
              useAppStore.getState().updateLayer(layerId, {
                geojson: result.geojson,
                ...(result.geoarrow ? { geoarrow: result.geoarrow } : {}),
                source: { ...currentLayer.source, type: "geojson", data: result.geojson },
                metadata: {
                  ...currentLayer.metadata,
                  warehousePushdown: {
                    ...meta,
                    lastSql: result.sql,
                    lastElapsedMs: result.elapsedMs,
                    lastRowCount: result.rowCount,
                    truncated: result.truncated,
                  },
                },
              });
            });
          })
          .catch(() => {
            // Abort or transient network error: keep last rendered snapshot intact.
          })
          .finally(() => {
            if (inflightRef.current.get(layerId) === controller) {
              inflightRef.current.delete(layerId);
            }
          });
      }
    };

    const scheduleRefresh = () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        refreshAll();
      }, VIEWPORT_DEBOUNCE_MS);
    };

    const unsubscribe = engine.onCameraIdle(scheduleRefresh);
    return () => {
      unsubscribe();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      for (const controller of inflightRef.current.values()) {
        controller.abort();
      }
      inflightRef.current.clear();
    };
  }, [mapControllerRef, mapReadyGeneration, projectGeneration]);
}
