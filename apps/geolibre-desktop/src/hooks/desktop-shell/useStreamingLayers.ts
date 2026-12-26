import { type StreamingLayerConfig, useAppStore, withoutHistory } from "@geolibre/core";
import { StreamingLayerController } from "@geolibre/map";
import { parseTimeValue } from "@geolibre/plugins/time-slider-binding";
import { getLayerTimeBinding } from "@geolibre/plugins/time-slider-state";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { notify } from "../../lib/notify";
import { isStreamingLayer } from "../../lib/streaming-layer";
import {
  clearStreamAutoConnectApprovals,
  isStreamAutoConnectApproved,
  revokeStreamAutoConnect,
  streamingConfigSignature,
  StreamingRateTracker,
  subscribeMqttOverWebSocket,
  useStreamingRuntimeStore,
  validateStreamingUrl,
} from "../../lib/streaming-runtime";

interface ManagedStreamEntry {
  readonly controller: StreamingLayerController;
  readonly signature: string;
  readonly rateTracker: StreamingRateTracker;
  readonly hasTemporalWindow: boolean;
  lastClearSeq: number;
  lastDesiredActive: boolean;
  lastEntityCount: number;
}

/**
 * Mounts and manages live {@link StreamingLayerController} instances for every
 * `type === "streaming"` layer in the active project.
 *
 * - Project-loaded streaming layers start paused until the user explicitly
 *   resumes them (preventing unsolicited outbound connections from untrusted
 *   `.geolibre` project files); layers newly added in the session connect
 *   immediately.
 * - Uses a fixed-memory O(1) 5-second circular rate tracker plus a 1-second
 *   maintenance tick to decay idle throughput to 0 and expire temporal-window
 *   features even when a feed goes silent.
 * - Updates layer GeoJSON snapshots inside `withoutHistory` so live ticks never
 *   pollute undo/redo history.
 */
export function useStreamingLayers(): void {
  const { t } = useTranslation();
  // Narrow selector keyed only on streaming layer membership, visibility, and config
  // so 4 Hz GeoJSON snapshot writes never re-trigger the reconcile effect.
  const streamingLayersKey = useAppStore((s) =>
    s.layers
      .filter(isStreamingLayer)
      .map(
        (layer) =>
          `${layer.id}:${layer.visible ? "1" : "0"}:${streamingConfigSignature(layer.streaming!)}`,
      )
      .join("|"),
  );
  const projectGeneration = useAppStore((s) => s.projectGeneration);
  const pausedSignature = useStreamingRuntimeStore((s) =>
    Object.entries(s.layers)
      .map(([id, rt]) => `${id}:${rt.paused ? "1" : "0"}`)
      .join("|"),
  );
  const clearTrailSeq = useStreamingRuntimeStore((s) => s.clearTrailSeq);
  const controllersRef = useRef<Map<string, ManagedStreamEntry>>(new Map());
  const prevProjectGenRef = useRef(projectGeneration);

  // Stop all active streams and reset session approvals when switching projects.
  useEffect(() => {
    if (prevProjectGenRef.current === projectGeneration) return;
    prevProjectGenRef.current = projectGeneration;
    const map = controllersRef.current;
    for (const entry of map.values()) {
      entry.controller.stop();
    }
    map.clear();
    clearStreamAutoConnectApprovals();
    useStreamingRuntimeStore.getState().reset();
  }, [projectGeneration]);

  // 1-second maintenance tick: decays idle throughput rates to 0 and refreshes
  // temporal-window filtering while a feed is silent.
  useEffect(() => {
    const timer = setInterval(() => {
      const nowMs = Date.now();
      const rtStore = useStreamingRuntimeStore.getState();
      for (const [layerId, entry] of controllersRef.current.entries()) {
        const rt = rtStore.layers[layerId];
        if (!rt) continue;
        const isActive = entry.lastDesiredActive && !rt.paused;
        const nextEps = isActive ? entry.rateTracker.getEventsPerSecond(nowMs) : 0;
        if (nextEps !== rt.eventsPerSecond) {
          rtStore.recordLayerSnapshot(layerId, {
            entityCount: entry.lastEntityCount,
            eventsPerSecond: nextEps,
            totalEvents: entry.rateTracker.getTotal(),
            nowMs,
          });
        }
        if (entry.hasTemporalWindow && isActive && entry.lastEntityCount > 0) {
          entry.controller.flushNow(nowMs);
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const managed = controllersRef.current;
    const streamingLayers = useAppStore.getState().layers.filter(isStreamingLayer);
    const activeIds = new Set(streamingLayers.map((layer) => layer.id));

    const startIfValid = (
      layerId: string,
      config: StreamingLayerConfig,
      controller: StreamingLayerController,
    ): void => {
      const urlCheck = validateStreamingUrl(config.protocol, config.url);
      if (!urlCheck.ok) {
        useStreamingRuntimeStore
          .getState()
          .setLayerStatus(layerId, "error", t(`addData.streaming.error.${urlCheck.code}`));
        return;
      }
      controller.start();
    };

    // Tear down controllers for removed layers.
    for (const [layerId, entry] of managed.entries()) {
      if (!activeIds.has(layerId)) {
        entry.controller.stop();
        managed.delete(layerId);
        revokeStreamAutoConnect(layerId);
        useStreamingRuntimeStore.getState().removeLayer(layerId);
      }
    }

    // Reconcile existing and newly added streaming layers.
    for (const layer of streamingLayers) {
      const config = layer.streaming;
      if (!config) continue;
      const sig = streamingConfigSignature(config);
      const existing = managed.get(layer.id);
      let configChanged = false;

      if (existing && existing.signature !== sig) {
        existing.controller.stop();
        managed.delete(layer.id);
        configChanged = true;
      }

      let entry = managed.get(layer.id);
      const liveRuntimeLayers = useStreamingRuntimeStore.getState().layers;
      if (!entry) {
        const layerId = layer.id;
        const autoApproved = isStreamAutoConnectApproved(layerId, config);
        // Project-loaded streams and unapproved config edits start paused so
        // untrusted project files or config changes never silently initiate
        // outbound WebSocket/SSE/MQTT connections.
        if (!autoApproved && (configChanged || liveRuntimeLayers[layerId] === undefined)) {
          useStreamingRuntimeStore.getState().setLayerPaused(layerId, true);
        }
        const rateTracker = new StreamingRateTracker(5);
        const controller = new StreamingLayerController(
          config,
          {
            onIngest: (ingestedCount, nowMs) => {
              rateTracker.record(ingestedCount, nowMs);
            },
            onSnapshot: (fc) => {
              const state = useAppStore.getState();
              const current = state.layers.find((item) => item.id === layerId);
              if (!current) return;
              const nowMs = Date.now();
              const entityCount = fc.features.filter((f) => f.geometry.type === "Point").length;
              const liveEntry = controllersRef.current.get(layerId);
              if (liveEntry) {
                liveEntry.lastEntityCount = entityCount;
              }
              const nextEps = rateTracker.getEventsPerSecond(nowMs);
              const nextTotal = rateTracker.getTotal();
              const prevRt = useStreamingRuntimeStore.getState().layers[layerId];
              if (
                !prevRt ||
                prevRt.entityCount !== entityCount ||
                prevRt.eventsPerSecond !== nextEps ||
                prevRt.totalEvents !== nextTotal
              ) {
                useStreamingRuntimeStore.getState().recordLayerSnapshot(layerId, {
                  entityCount,
                  eventsPerSecond: nextEps,
                  totalEvents: nextTotal,
                  nowMs,
                });
              }
              const existingBinding = getLayerTimeBinding(current);
              let nextMetadata: Record<string, unknown> | undefined;
              if (existingBinding && "property" in existingBinding) {
                let snapMin = Number.POSITIVE_INFINITY;
                let snapMax = Number.NEGATIVE_INFINITY;
                for (const feature of fc.features) {
                  const raw = feature.properties?.[existingBinding.property];
                  if (raw === null || raw === undefined || raw === "") continue;
                  const ms = parseTimeValue(raw);
                  if (ms === null) continue;
                  if (ms < snapMin) snapMin = ms;
                  if (ms > snapMax) snapMax = ms;
                }
                if (Number.isFinite(snapMin) && Number.isFinite(snapMax)) {
                  const nextMin = Math.min(existingBinding.min, snapMin);
                  const nextMax = Math.max(existingBinding.max, snapMax);
                  if (nextMin !== existingBinding.min || nextMax !== existingBinding.max) {
                    nextMetadata = {
                      ...current.metadata,
                      timeBinding: {
                        ...existingBinding,
                        min: nextMin,
                        max: nextMax,
                      },
                    };
                  }
                }
              }
              withoutHistory(() => {
                useAppStore.getState().updateLayer(layerId, {
                  geojson: fc,
                  source: { ...current.source, type: "geojson", data: fc },
                  ...(nextMetadata ? { metadata: nextMetadata } : {}),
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
          },
          {
            flushIntervalMs: 250,
            adapters: {
              subscribeMqtt: subscribeMqttOverWebSocket,
            },
          },
        );
        const freshRt = useStreamingRuntimeStore.getState().layers[layerId];
        const initiallyPaused = !layer.visible || (freshRt?.paused ?? !autoApproved);
        entry = {
          controller,
          signature: sig,
          rateTracker,
          hasTemporalWindow: Boolean(config.temporalWindowMs && config.temporalWindowMs > 0),
          lastClearSeq: clearTrailSeq[layerId] ?? 0,
          lastDesiredActive: !initiallyPaused,
          lastEntityCount: 0,
        };
        managed.set(layer.id, entry);
        if (!initiallyPaused) {
          startIfValid(layerId, config, controller);
        }
      } else {
        const isPaused = liveRuntimeLayers[layer.id]?.paused === true || !layer.visible;
        const desiredActive = !isPaused;
        const status = entry.controller.getStatus();

        // Only act on explicit desiredActive transitions so an unexpected server
        // close does not trigger an unbounded tight reconnect loop.
        if (
          !desiredActive &&
          (status === "connected" || status === "connecting" || status === "error")
        ) {
          entry.controller.stop();
          entry.rateTracker.resetWindow();
          useStreamingRuntimeStore.getState().recordLayerSnapshot(layer.id, {
            entityCount: entry.lastEntityCount,
            eventsPerSecond: 0,
            totalEvents: entry.rateTracker.getTotal(),
            nowMs: Date.now(),
          });
        } else if (desiredActive && !entry.lastDesiredActive) {
          startIfValid(layer.id, config, entry.controller);
        }
        entry.lastDesiredActive = desiredActive;

        const seq = clearTrailSeq[layer.id] ?? 0;
        if (seq !== entry.lastClearSeq) {
          entry.lastClearSeq = seq;
          entry.controller.getRingBuffer().clear();
          entry.controller.flushNow();
        }
      }
    }
  }, [streamingLayersKey, pausedSignature, clearTrailSeq, t]);

  // Clean up every stream and reset runtime state on unmount so a remount
  // after an error-boundary reset never inherits an earlier project's
  // unpaused state.
  useEffect(() => {
    const map = controllersRef.current;
    return () => {
      for (const entry of map.values()) {
        entry.controller.stop();
      }
      map.clear();
      useStreamingRuntimeStore.getState().reset();
    };
  }, []);
}
