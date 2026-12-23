import {
  effectiveLayerRenderState,
  IDENTIFY_ALL_LAYERS_ID,
  identifyAllIncludes,
  isMapClickClaimed,
  isPopupClickEnabled,
  isPopupHoverEnabled,
  resolvePopupMaxWidth,
  useAppStore,
  type GeoLibreLayer,
  type PopupRank,
} from "@geolibre/core";
import type { Cartesian2 } from "@cesium/core";
import type { Feature } from "geojson";
import type { CesiumWidget } from "@cesium/engine";
import type { CesiumEngine } from "./cesium-engine";
import {
  createHoverTooltipElement,
  createIdentifyPopupElement,
  DEFAULT_POPUP_RANK_LABELS,
  rankPopupHits,
  type PopupRankLabels,
} from "./feature-popup";
import {
  isPixelIdentifyLayer,
  pixelIdentifyProperties,
  timeSliderBridge,
} from "./identify-sources";
import type { IdentifiedFeature } from "./map-engine";

/**
 * A globe hit as the GeoJSON feature popup expressions read.
 *
 * @param hit - A feature the globe picked.
 * @returns The feature, or `null` when the hit carries no geometry.
 */
function hitFeature(hit: IdentifiedFeature): Feature | null {
  return hit.geometry
    ? { type: "Feature", properties: hit.properties, geometry: hit.geometry }
    : null;
}

/** Globe input uses the same popup field, expression and sanitization path as 2D. */
export function installCesiumInteractions(
  C: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  engine: CesiumEngine,
  closeLabel: () => string = () => "Close",
  rankLabels: () => PopupRankLabels = () => DEFAULT_POPUP_RANK_LABELS,
): () => void {
  const handler = new C.ScreenSpaceEventHandler(viewer.canvas);
  const host = viewer.canvas.parentElement!;
  let popup: HTMLElement | null = null;
  // Layers whose features the open click popup shows, so hiding one closes it.
  let popupLayerIds: string[] = [];
  let popupResizeObserver: ResizeObserver | null = null;
  let hover: HTMLElement | null = null;
  // Layer the hover tooltip shows, so hiding it clears the tooltip too.
  let hoverLayerId: string | null = null;
  let pixelAbort: AbortController | null = null;
  let pending: Cartesian2 | null = null;
  // Where the cursor last rested over the canvas. Outlives `pending`, which a
  // camera move clears, so the readout can be restored once the move settles.
  let lastPointer: Cartesian2 | null = null;
  let frame = 0;
  let moving = false;
  const setIdentifyCursor = (active: boolean) => {
    viewer.canvas.style.cursor = active ? "crosshair" : "";
  };
  const publishPointer = (point: Cartesian2 | null) => {
    const state = useAppStore.getState();
    const pointer = point ? engine.readPointerAtScreen(point) : null;
    state.setPointerCoords(pointer?.coordinates ?? null);
    state.setPointerElevation(
      state.preferences.map.showPointerElevation ? (pointer?.elevation ?? null) : null,
    );
    return state;
  };
  const clearHover = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    pending = null;
    hover?.remove();
    hover = null;
    hoverLayerId = null;
  };
  const clearPopup = () => {
    pixelAbort?.abort();
    pixelAbort = null;
    popupResizeObserver?.disconnect();
    popupResizeObserver = null;
    popup?.remove();
    popup = null;
    popupLayerIds = [];
  };
  const place = (
    content: HTMLElement,
    point: Cartesian2,
    isHover: boolean,
    configuredMaxWidth?: number,
  ) => {
    const hasImage = !isHover && content.querySelector(".geolibre-popup-image") !== null;
    const box = document.createElement("div");
    box.className = isHover ? "geolibre-hover-tooltip" : "geolibre-identify-popup";
    if (hasImage) box.classList.add("geolibre-identify-image-popup");
    // The globe's popup is this box, not a MapLibre shell, so an author's
    // `maxWidth` has to widen it here too — the root inside it can only ever
    // use the width the box gives it. It reaches `width` only for a box
    // carrying a picture, the same split `applyPopupWidth` makes in 2D: a
    // text-only popup keeps shrinking to its content with the author's value
    // as its ceiling, rather than padding every short feature out to it.
    const configuredWidth =
      configuredMaxWidth === undefined
        ? undefined
        : `min(${configuredMaxWidth}px, calc(100% - 24px))`;
    Object.assign(box.style, {
      position: "absolute",
      zIndex: "10",
      width: hasImage ? (configuredWidth ?? "min(420px, calc(100% - 24px))") : "auto",
      maxWidth: configuredWidth ?? (hasImage ? "min(900px, calc(100% - 24px))" : "min(280px, 80%)"),
      maxHeight: hasImage ? "calc(100% - 24px)" : "60%",
      overflow: "auto",
      resize: hasImage ? "both" : "none",
      padding: "10px",
      borderRadius: "6px",
      background: "hsl(var(--background))",
      color: "hsl(var(--foreground))",
      boxShadow: "0 2px 12px #0005",
      pointerEvents: isHover ? "none" : "auto",
    });
    if (!isHover) {
      const close = document.createElement("button");
      close.type = "button";
      close.textContent = "×";
      close.setAttribute("aria-label", closeLabel());
      close.className =
        "absolute end-1 top-1 rounded px-1 text-lg hover:bg-muted focus-visible:outline";
      close.addEventListener("click", clearPopup);
      box.append(close);
    }
    box.append(content);
    host.append(box);
    const gap = 12;
    const positionBox = () => {
      const right = point.x + gap;
      const below = point.y + gap;
      box.style.left = `${
        right + box.offsetWidth <= host.clientWidth
          ? right
          : Math.max(0, point.x - gap - box.offsetWidth)
      }px`;
      box.style.top = `${
        below + box.offsetHeight <= host.clientHeight
          ? below
          : Math.max(0, point.y - gap - box.offsetHeight)
      }px`;
    };
    // Which side of the cursor the box sits on is a placement-time decision.
    // Re-deciding it while the user drags the native resize handle would flip
    // the box to the other side of the pointer mid-drag, so a resize only pulls
    // the box back inside the host without moving its anchored edges.
    const clampBox = () => {
      const left = Number.parseFloat(box.style.left) || 0;
      const top = Number.parseFloat(box.style.top) || 0;
      box.style.left = `${Math.max(0, Math.min(left, host.clientWidth - box.offsetWidth))}px`;
      box.style.top = `${Math.max(0, Math.min(top, host.clientHeight - box.offsetHeight))}px`;
    };
    positionBox();
    // Lazy popup images have no intrinsic height during the first placement.
    // Reposition on the next layout even when the browser already cached the
    // image, and again after an uncached image loads.
    requestAnimationFrame(positionBox);
    for (const image of box.querySelectorAll("img")) {
      if (!image.complete) image.addEventListener("load", positionBox, { once: true });
    }
    if (hasImage && typeof ResizeObserver !== "undefined") {
      popupResizeObserver?.disconnect();
      popupResizeObserver = new ResizeObserver(clampBox);
      popupResizeObserver.observe(box);
    }
    return box;
  };
  handler.setInputAction((event: { endPosition: Cartesian2 }) => {
    pending = C.Cartesian2.clone(event.endPosition);
    lastPointer = pending;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const point = pending;
      const state = publishPointer(point);
      hover?.remove();
      hover = null;
      hoverLayerId = null;
      if (!point || moving || !state.hoverTooltipsEnabled) return;
      if (!state.layers.some((layer) => isPopupHoverEnabled(layer.popup))) return;
      for (const hit of engine.identifyAtScreen(point)) {
        const layer = state.layers.find((item) => item.id === hit.layerId);
        if (!layer || !isPopupHoverEnabled(layer.popup)) continue;
        const content = createHoverTooltipElement(layer.name, hit.properties, {
          popup: layer.popup,
          fieldVisibility: layer.fieldVisibility,
          feature: hit.geometry
            ? { type: "Feature", properties: hit.properties, geometry: hit.geometry }
            : null,
          zoom: engine.readView().zoom,
        });
        if (content) {
          hover = place(content, point, true, resolvePopupMaxWidth(layer.popup));
          hoverLayerId = layer.id;
        }
        break;
      }
    });
  }, C.ScreenSpaceEventType.MOUSE_MOVE);
  handler.setInputAction((event: { position: Cartesian2 }) => {
    clearHover();
    clearPopup();
    const state = useAppStore.getState();
    const target = state.identifyLayerId;
    // A drawing map tool (Measure) owns the click: it is a vertex, not a pick.
    if (!target || isMapClickClaimed()) return;
    const hits = engine.identifyAtScreen(
      event.position,
      target && target !== IDENTIFY_ALL_LAYERS_ID ? target : undefined,
    );
    const content = document.createElement("div");
    let selected = false;
    // Several layers can answer one click on the globe, so the box takes the
    // widest width any of them asked for.
    let widest: number | undefined;
    const shown: { hit: IdentifiedFeature; layer: GeoLibreLayer }[] = [];
    for (const hit of hits) {
      const layer = state.layers.find((item) => item.id === hit.layerId);
      if (!layer || !isPopupClickEnabled(layer.popup)) continue;
      if (
        target === IDENTIFY_ALL_LAYERS_ID &&
        !identifyAllIncludes(layer.id, state.identifyLayerIds)
      )
        continue;
      shown.push({ hit, layer });
      if (target !== IDENTIFY_ALL_LAYERS_ID) break;
    }
    // Read the camera only for a click that opens a popup.
    const zoom = shown.length > 0 ? engine.readView().zoom : 0;
    // Identify-all can list many features of one layer: rank each layer's
    // features in one pass over it rather than one pass per feature.
    const standings = new Map<IdentifiedFeature, Map<string, PopupRank>>();
    const byLayer = new Map<GeoLibreLayer, IdentifiedFeature[]>();
    for (const { hit, layer } of shown) {
      const group = byLayer.get(layer);
      if (group) group.push(hit);
      else byLayer.set(layer, [hit]);
    }
    for (const [layer, group] of byLayer) {
      const ranked = rankPopupHits(
        group.map((hit) => ({ properties: hit.properties, feature: hitFeature(hit) })),
        layer,
        zoom,
      );
      ranked?.forEach((standing, index) => standings.set(group[index], standing));
    }
    for (const { hit, layer } of shown) {
      const configured = resolvePopupMaxWidth(layer.popup);
      if (configured !== undefined) widest = Math.max(widest ?? configured, configured);
      popupLayerIds.push(layer.id);
      content.append(
        createIdentifyPopupElement(layer.name, hit.properties, hit.featureId ?? undefined, {
          popup: layer.popup,
          fieldVisibility: layer.fieldVisibility,
          feature: hitFeature(hit),
          zoom,
          rank: { layer, labels: rankLabels(), standings: standings.get(hit) },
        }),
      );
      if (!selected) {
        selected = true;
        state.selectLayer(layer.id);
        state.selectFeature(hit.featureId);
      }
    }
    const pos = { x: event.position.x, y: event.position.y } as Cartesian2;
    if (content.childElementCount) {
      popup = place(content, pos, false, widest);
    } else {
      state.selectFeature(null);
    }
    const shouldQueryPixels = target === IDENTIFY_ALL_LAYERS_ID || content.childElementCount === 0;
    if (!shouldQueryPixels) return;
    const pointer = engine.readPointerAtScreen(event.position);
    const identifyPixelAt = timeSliderBridge()?.identifyPixelAt;
    if (!pointer || !identifyPixelAt) return;
    const candidates =
      target === IDENTIFY_ALL_LAYERS_ID
        ? [...state.layers]
            .reverse()
            .filter(
              (l) =>
                effectiveLayerRenderState(l, state.layerGroups).visible &&
                isPopupClickEnabled(l.popup) &&
                identifyAllIncludes(l.id, state.identifyLayerIds) &&
                isPixelIdentifyLayer(l),
            )
        : state.layers.filter(
            (l) => l.id === target && isPopupClickEnabled(l.popup) && isPixelIdentifyLayer(l),
          );
    if (!candidates.length) return;
    const controller = new AbortController();
    pixelAbort = controller;
    void Promise.all(
      candidates.map((pixelLayer) =>
        identifyPixelAt(pixelLayer.id, pointer.coordinates, { signal: controller.signal })
          .then((result) => (result ? { layer: pixelLayer, result } : null))
          .catch((error) => {
            if (!controller.signal.aborted) {
              console.warn("[GeoLibre] Cesium pixel identify failed:", error);
            }
            return null;
          }),
      ),
    ).then((settled) => {
      if (controller.signal.aborted) return;
      if (pixelAbort === controller) pixelAbort = null;
      const latest = useAppStore.getState();
      const pixelHits = settled.filter(
        (
          item,
        ): item is {
          layer: (typeof candidates)[number];
          result: NonNullable<Awaited<ReturnType<typeof identifyPixelAt>>>;
        } => {
          if (item === null) return false;
          const liveLayer = latest.layers.find((l) => l.id === item.layer.id);
          return (
            liveLayer !== undefined &&
            !layerHidden(latest, liveLayer.id) &&
            isPopupClickEnabled(liveLayer.popup) &&
            (target !== IDENTIFY_ALL_LAYERS_ID ||
              identifyAllIncludes(liveLayer.id, latest.identifyLayerIds))
          );
        },
      );
      if (!pixelHits.length) return;
      for (const { layer: pixelLayer, result } of pixelHits) {
        const liveLayer = latest.layers.find((l) => l.id === pixelLayer.id) ?? pixelLayer;
        const configured = resolvePopupMaxWidth(liveLayer.popup);
        if (configured !== undefined) widest = Math.max(widest ?? configured, configured);
        popupLayerIds.push(liveLayer.id);
        content.append(
          createIdentifyPopupElement(liveLayer.name, pixelIdentifyProperties(result), undefined, {
            popup: liveLayer.popup,
            fieldVisibility: liveLayer.fieldVisibility,
            zoom: engine.readView().zoom,
          }),
        );
      }
      popupResizeObserver?.disconnect();
      popupResizeObserver = null;
      popup?.remove();
      popup = place(content, pos, false, widest);
    });
  }, C.ScreenSpaceEventType.LEFT_CLICK);
  // Highlight only: CesiumCanvas owns the zoom-to-selection fit, including
  // suppressing it when an Identify restore reselects a feature.
  const selection = () => {
    const state = useAppStore.getState();
    engine.highlightFeature(
      state.layers.find((layer) => layer.id === state.selectedLayerId),
      state.selectedFeatureIds.length ? state.selectedFeatureIds : state.selectedFeatureId,
    );
  };
  const layerHidden = (state: ReturnType<typeof useAppStore.getState>, id: string) => {
    const layer = state.layers.find((item) => item.id === id);
    return !layer || !effectiveLayerRenderState(layer, state.layerGroups).visible;
  };
  const popupLayerHidden = (state: ReturnType<typeof useAppStore.getState>) =>
    popupLayerIds.some((id) => layerHidden(state, id));
  const unsubscribe = useAppStore.subscribe((state, prev) => {
    if (!state.hoverTooltipsEnabled && prev.hoverTooltipsEnabled) clearHover();
    if (state.preferences.map.showPointerElevation !== prev.preferences.map.showPointerElevation) {
      state.setPointerElevation(
        state.preferences.map.showPointerElevation && lastPointer
          ? (engine.readPointerAtScreen(lastPointer)?.elevation ?? null)
          : null,
      );
    }
    if (
      state.selectedLayerId !== prev.selectedLayerId ||
      state.selectedFeatureIds !== prev.selectedFeatureIds ||
      state.selectedFeatureId !== prev.selectedFeatureId
    )
      selection();
    if (
      state.identifyLayerId !== prev.identifyLayerId ||
      ((state.layers !== prev.layers || state.layerGroups !== prev.layerGroups) &&
        popupLayerHidden(state)) ||
      (state.layers !== prev.layers &&
        state.identifyLayerId &&
        state.identifyLayerId !== IDENTIFY_ALL_LAYERS_ID &&
        !state.layers.some((layer) => layer.id === state.identifyLayerId))
    ) {
      clearPopup();
    }
    if (
      hoverLayerId &&
      (state.layers !== prev.layers || state.layerGroups !== prev.layerGroups) &&
      layerHidden(state, hoverLayerId)
    ) {
      clearHover();
    }
    if (state.identifyLayerId !== prev.identifyLayerId) {
      setIdentifyCursor(Boolean(state.identifyLayerId));
    }
  });
  const escape = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      clearHover();
      clearPopup();
    }
  };
  const leave = () => {
    clearHover();
    lastPointer = null;
    useAppStore.getState().setPointerCoords(null);
  };
  viewer.canvas.addEventListener("mouseleave", leave);
  window.addEventListener("keydown", escape);
  const moveStart = () => {
    moving = true;
    clearHover();
    clearPopup();
    useAppStore.getState().setPointerCoords(null);
  };
  const moveEnd = () => {
    moving = false;
    // Home, fullscreen, a scene-mode switch or drag momentum move the camera
    // without a pointer event, so re-read the resting cursor instead of
    // leaving the readout blank until the mouse moves again.
    if (lastPointer) publishPointer(lastPointer);
  };
  viewer.camera.moveStart.addEventListener(moveStart);
  viewer.camera.moveEnd.addEventListener(moveEnd);

  selection();
  setIdentifyCursor(Boolean(useAppStore.getState().identifyLayerId));
  return () => {
    unsubscribe();
    handler.destroy();
    leave();
    clearPopup();
    setIdentifyCursor(false);
    viewer.canvas.removeEventListener("mouseleave", leave);
    window.removeEventListener("keydown", escape);
    viewer.camera.moveStart.removeEventListener(moveStart);
    viewer.camera.moveEnd.removeEventListener(moveEnd);
  };
}
