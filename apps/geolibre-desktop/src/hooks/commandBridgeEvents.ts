import type { MapEngine } from "@geolibre/map";

export interface ViewChangePayload {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
  bounds: [number, number, number, number] | null;
}

/**
 * Snapshot the engine's current camera state for outbound `"view-change"` bridge
 * events consumed by Python/Dash hosts (for example `DashMap.viewData`).
 */
export function buildViewChangePayload(
  engine: Pick<MapEngine, "readView" | "getViewBounds">,
): ViewChangePayload {
  const view = engine.readView();
  const rawBounds = view.bbox ?? engine.getViewBounds() ?? null;
  return {
    center: [view.center[0], view.center[1]],
    zoom: view.zoom,
    bearing: view.bearing,
    pitch: view.pitch,
    bounds: rawBounds ? [rawBounds[0], rawBounds[1], rawBounds[2], rawBounds[3]] : null,
  };
}

/**
 * Subscribe a live {@link MapEngine} to the bridge's `"click"` and
 * `"view-change"` (camera idle / `moveend`) events.
 */
export function attachEngineListeners(
  engine: Pick<
    MapEngine,
    "identifyFeatures" | "onMapClick" | "onCameraIdle" | "readView" | "getViewBounds"
  >,
  emit: (eventName: string, payload: unknown) => void,
): () => void {
  const unsubscribeClick = engine.onMapClick((lngLat) => {
    emit("click", {
      lngLat,
      features: engine.identifyFeatures(lngLat) ?? [],
    });
  });
  let lastViewKey: string | null = null;
  const unsubscribeCameraIdle = engine.onCameraIdle(() => {
    const payload = buildViewChangePayload(engine);
    const key = JSON.stringify(payload);
    if (key === lastViewKey) return;
    lastViewKey = key;
    emit("view-change", payload);
  });
  return () => {
    unsubscribeClick();
    unsubscribeCameraIdle();
  };
}
