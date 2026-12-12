import { useAppStore, withoutHistory } from "@geolibre/core";
import { StreamingLayerController } from "@geolibre/map";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { notify } from "../../lib/notify";
import { streamingConfigSignature, useStreamingRuntimeStore } from "../../lib/streaming-runtime";

interface ManagedStreamEntry {
  readonly controller: StreamingLayerController;
  readonly signature: string;
  eventCounts: Array<{ ts: number; count: number }>;
  totalEvents: number;
  lastClearSeq: number;
}

/**
 * Mounts and manages live {@link StreamingLayerController} instances for every
 * `type === "streaming"` layer in the active project.
 *
 * - Updates layer GeoJSON snapshots inside `withoutHistory` so live ticks never
 *   pollute undo/redo history.
 * - Honors per-layer pause toggles and Clear Trails requests from
 *   `useStreamingRuntimeStore`.
 * - Dispatches geofence enter/exit alerts to both the runtime log and the toast
 *   notification queue.
 */
export function useStreamingLayers(): void {
  const { t } = useTranslation();
  const layers = useAppStore((s) => s.layers);
  const projectGeneration = useAppStore((s) => s.projectGeneration);
  const runtimeLayers = useStreamingRuntimeStore((s) => s.layers);
  const clearTrailSeq = useStreamingRuntimeStore((s) => s.clearTrailSeq);
  const controllersRef = useRef<Map<string, ManagedStreamEntry>>(new Map());

  // Stop all active streams when switching projects.
  useEffect(() => {
    const map = controllersRef.current;
    for (const entry of map.values()) {
      entry.controller.stop();
    }
    map.clear();
    useStreamingRuntimeStore.getState().reset();
  }, [projectGeneration]);

  useEffect(() => {
    const managed = controllersRef.current;
    const streamingLayers = layers.filter(
      (layer) => layer.type === "streaming" && layer.streaming !== undefined,
    );
    const activeIds = new Set(streamingLayers.map((layer) => layer.id));

    // Tear down controllers for removed layers.
    for (const [layerId, entry] of managed.entries()) {
      if (!activeIds.has(layerId)) {
        entry.controller.stop();
        managed.delete(layerId);
        useStreamingRuntimeStore.getState().removeLayer(layerId);
      }
    }

    // Reconcile existing and newly added streaming layers.
    for (const layer of streamingLayers) {
      const config = layer.streaming;
      if (!config) continue;
      const sig = streamingConfigSignature(config);
      const existing = managed.get(layer.id);
      const isPaused = runtimeLayers[layer.id]?.paused === true || !layer.visible;

      if (existing && existing.signature !== sig) {
        existing.controller.stop();
        managed.delete(layer.id);
      }

      let entry = managed.get(layer.id);
      if (!entry) {
        const layerId = layer.id;
        const controller = new StreamingLayerController(config, {
          onIngest: (ingestedCount, nowMs) => {
            const liveEntry = controllersRef.current.get(layerId);
            if (!liveEntry) return;
            liveEntry.totalEvents += ingestedCount;
            liveEntry.eventCounts.push({ ts: nowMs, count: ingestedCount });
            const cutoff = nowMs - 5000;
            liveEntry.eventCounts = liveEntry.eventCounts.filter((sample) => sample.ts >= cutoff);
          },
          onSnapshot: (fc) => {
            const state = useAppStore.getState();
            const current = state.layers.find((item) => item.id === layerId);
            if (!current) return;
            const nowMs = Date.now();
            const liveEntry = controllersRef.current.get(layerId);
            if (liveEntry) {
              const cutoff = nowMs - 5000;
              liveEntry.eventCounts = liveEntry.eventCounts.filter(
                (sample) => sample.ts >= cutoff,
              );
              const windowTotal = liveEntry.eventCounts.reduce(
                (sum, sample) => sum + sample.count,
                0,
              );
              const eps = Number((windowTotal / 5).toFixed(1));
              const entityCount = fc.features.filter((f) => f.geometry.type === "Point").length;
              useStreamingRuntimeStore.getState().recordLayerSnapshot(layerId, {
                entityCount,
                eventsPerSecond: eps,
                totalEvents: liveEntry.totalEvents,
                nowMs,
              });
            }
            withoutHistory(() => {
              useAppStore.getState().updateLayer(layerId, {
                geojson: fc,
                source: { ...current.source, type: "geojson", data: fc },
              });
            });
          },
          onStatusChange: (status, error) => {
            useStreamingRuntimeStore.getState().setLayerStatus(layerId, status, error);
          },
          onGeofenceAlert: (alert) => {
            const current = useAppStore.getState().layers.find((item) => item.id === layerId);
            const layerName = current?.name ?? layerId;
            useStreamingRuntimeStore.getState().pushAlert(layerId, layerName, alert);
            const message =
              alert.transition === "enter"
                ? t("streaming.alert.entered", {
                    entity: alert.entityId,
                    fence: alert.geofenceName,
                  })
                : t("streaming.alert.exited", {
                    entity: alert.entityId,
                    fence: alert.geofenceName,
                  });
            notify.warning(message, {
              description: layerName,
              dedupeKey: `geofence:${layerId}:${alert.geofenceId}:${alert.entityId}:${alert.transition}`,
            });
          },
        });
        entry = {
          controller,
          signature: sig,
          eventCounts: [],
          totalEvents: 0,
          lastClearSeq: clearTrailSeq[layerId] ?? 0,
        };
        managed.set(layerId, entry);
        if (!isPaused) {
          controller.start();
        }
      } else {
        const status = entry.controller.getStatus();
        if (isPaused && (status === "connected" || status === "connecting")) {
          entry.controller.stop();
        } else if (!isPaused && (status === "idle" || status === "closed")) {
          entry.controller.start();
        }

        const seq = clearTrailSeq[layer.id] ?? 0;
        if (seq !== entry.lastClearSeq) {
          entry.lastClearSeq = seq;
          entry.controller.getRingBuffer().clear();
          entry.controller.flushNow();
        }
      }
    }
  }, [layers, runtimeLayers, clearTrailSeq, t]);

  // Clean up every stream on unmount.
  useEffect(() => {
    const map = controllersRef.current;
    return () => {
      for (const entry of map.values()) {
        entry.controller.stop();
      }
      map.clear();
    };
  }, []);
}
