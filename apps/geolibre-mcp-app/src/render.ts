import { applyGroupEffects, type GeoLibreLayer, type GeoLibreProject } from "@geolibre/core";
import {
  createBlankMapStyle,
  isMapboxStyleUrl,
  resolveMapStyle,
  unregisterPMTilesArchive,
  type LayerSync,
} from "@geolibre/map/headless";
import type { RequestTransformFunction } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
import type { PreviewCameraState } from "./authoring-bridge";
import {
  collectClickedFeatures,
  createFeatureInspectorElement,
  type IdentifiedFeatureItem,
} from "./feature-inspector";
import { attachGraticulePreview, extractPreviewGraticuleConfig } from "./graticule-preview";
import { getPreviewLayerBounds, type BoundsTuple } from "./layer-inspector";
import type { NetworkConsent } from "./network-consent";
import { isRegisteredPMTilesRequest } from "./pmtiles-preview";
import {
  attachPreviewControls,
  planPreviewControls,
  type PreviewBookmarkItem,
} from "./preview-controls";
import { getPreviewLocale, previewI18n } from "./preview-i18n";
import {
  applyBookmarkLayerVisibility,
  applyPreviewStyleToMap,
  computeGroupOpacityMultiplier,
  filterIdentifyItemsAfterHide,
  findErrorLayer,
  fitMapToBounds,
  flyToBookmarkCamera,
  formatErrorSource,
  needsAsyncLayerDiscovery,
  planPreviewLayers,
  readMapCamera,
  registerConsentPMTiles,
  resetFailedPMTilesArchive,
  resetMapCamera,
  runAsyncCogLoad,
  runAsyncLayerDiscovery,
  safeErrorMessage,
  syncAnchoredLayer,
  type PlannedPreviewLayer,
  type PreviewMapError,
} from "./render-helpers";
import type { LayerStyleDraft, LayerStyleEditMode } from "./style-editor";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.render");

export interface PreviewRenderOptions {
  transformRequest: RequestTransformFunction;
  fetchRange: NetworkConsent["fetchRange"];
  fetchJson: NetworkConsent["fetchJson"];
  fullscreenContainer?: HTMLElement;
  canShareContext?: boolean;
  canSendMessage?: boolean;
  onShareFeature?(
    item: IdentifiedFeatureItem,
    title: string,
    mode: "context" | "message",
    lngLat: { lng: number; lat: number } | undefined,
    camera: PreviewCameraState,
  ): Promise<boolean> | boolean | void;
  onCameraChange?(camera: PreviewCameraState): void;
  onReady(): void;
  onError(source: string, message: string): void;
  onNotice?(message: string): void;
  onStateChange?(): void;
  onAnnounce?(message: string): void;
}

export interface PreviewMapController {
  map: maplibregl.Map;
  setLayerVisible(layerId: string, visible: boolean): boolean;
  previewLayerStyle(
    layerId: string,
    draft: LayerStyleDraft,
    mode: Exclude<LayerStyleEditMode, null>,
  ): boolean;
  zoomToLayer(layerId: string): boolean;
  resetView(): void;
  setSavedMapView(view: PreviewCameraState): void;
  getCameraState(): PreviewCameraState;
  jumpToBookmark(bookmark: PreviewBookmarkItem): void;
  retryFailed(): boolean;
  getVisibilityMap(): ReadonlyMap<string, boolean>;
  getDiscoveredBounds(): ReadonlyMap<string, BoundsTuple>;
  closePopup(): boolean;
  refreshPopup(): void;
  refreshControlsLocale(): void;
}

/** Decoded COG previews served to MapLibre's image source, by request URL. */
const COG_PROTOCOL = "geolibre-cog";
const cogImages = new Map<string, ArrayBuffer>();
let cogImageSequence = 0;

export function renderProject(
  container: HTMLElement,
  project: GeoLibreProject,
  options: PreviewRenderOptions,
): PreviewMapController {
  const useBlankStyle =
    project.basemapVisible === false || isMapboxStyleUrl(project.basemapStyleUrl);
  const layers = applyGroupEffects(project.layers, project.layerGroups ?? []);
  const { plannedLayers, plannedById, visibilityById } = planPreviewLayers(layers);
  const controlPlan = planPreviewControls(project);
  const graticuleConfig = extractPreviewGraticuleConfig(project);

  const renderable = plannedLayers.map(({ layer }) => layer);
  const lifecycle = new AbortController();
  const discoveredLayers = new Map<string, GeoLibreLayer>();
  const discoveredBounds = new Map<string, BoundsTuple>();
  const layerSyncs = new Map<string, LayerSync>();
  const mountedLayers = new Set<string>();
  const pendingAsync = new Map<string, number>();
  const failedLayerIds = new Set<string>();
  const pmtilesKeys = new Set<string>();
  const ownCogUrls = new Set<string>();
  const cogUrlByLayer = new Map<string, string>();
  let graticuleHandle: { refresh(): void; dispose(): void } | null = null;

  for (const { layer, kind } of plannedLayers) {
    if (kind === "pmtiles" && layer.visible) {
      registerConsentPMTiles(layer, pmtilesKeys, options.fetchRange, lifecycle.signal);
    }
  }

  const transformRequest: RequestTransformFunction = (url, resourceType) => {
    if (isRegisteredPMTilesRequest(url, pmtilesKeys) || ownCogUrls.has(url)) return { url };
    return options.transformRequest(url, resourceType);
  };
  maplibregl.addProtocol(COG_PROTOCOL, async (request) => {
    const data = cogImages.get(request.url);
    if (!data) throw new Error(t("imageUnavailable"));
    return { data };
  });

  const map = new maplibregl.Map({
    container,
    style: useBlankStyle ? createBlankMapStyle() : resolveMapStyle(project.basemapStyleUrl),
    center: project.mapView.center,
    zoom: project.mapView.zoom,
    bearing: project.mapView.bearing,
    pitch: project.mapView.pitch,
    attributionControl: controlPlan.attribution ? { compact: true } : false,
    maplibreLogo: false,
    transformRequest,
  });

  const attachedControls = attachPreviewControls(map, project, {
    fullscreenContainer: options.fullscreenContainer,
  });

  let savedMapView: GeoLibreProject["mapView"] = { ...project.mapView };
  let styleReady = false;
  let usedBlankFallback = useBlankStyle;
  let basemapFailed = false;
  let notifiedReady = false;
  let styleGeneration = 0;
  let asyncAttemptSeq = 0;

  const runTrackedAsync = (layerId: string, task: () => Promise<void>): void => {
    if (pendingAsync.has(layerId)) return;
    const token = ++asyncAttemptSeq;
    pendingAsync.set(layerId, token);
    failedLayerIds.delete(layerId);
    void task().finally(() => {
      if (pendingAsync.get(layerId) === token) pendingAsync.delete(layerId);
    });
  };

  const addCogLayer = (planned: PlannedPreviewLayer, styleGen: number): void =>
    runTrackedAsync(planned.layer.id, () =>
      runAsyncCogLoad({
        planned,
        styleGen,
        getStyleGen: () => styleGeneration,
        signal: lifecycle.signal,
        fetchRange: options.fetchRange,
        map,
        cogProtocol: COG_PROTOCOL,
        nextCogSeq: () => (cogImageSequence += 1),
        cogImages,
        ownCogUrls,
        cogUrlByLayer,
        visibilityById,
        discoveredBounds,
        mountedLayers,
        failedLayerIds,
        onNotice: options.onNotice,
        onStateChange: options.onStateChange,
        onError: options.onError,
      }),
    );

  const loadDiscoveredLayer = (planned: PlannedPreviewLayer, styleGen: number): void =>
    runTrackedAsync(planned.layer.id, () =>
      runAsyncLayerDiscovery({
        planned,
        styleGen,
        getStyleGen: () => styleGeneration,
        signal: lifecycle.signal,
        fetchJson: options.fetchJson,
        map,
        layerSyncs,
        visibilityById,
        discoveredLayers,
        discoveredBounds,
        mountedLayers,
        failedLayerIds,
        onNotice: options.onNotice,
        onStateChange: options.onStateChange,
        onError: options.onError,
      }),
    );

  const mountLayer = (planned: PlannedPreviewLayer): void => {
    const { layer, kind, anchorId } = planned;
    if (visibilityById.get(layer.id) !== true) return;
    try {
      if (kind === "cog") {
        addCogLayer(planned, styleGeneration);
        return;
      }
      if (kind === "pmtiles") {
        registerConsentPMTiles(layer, pmtilesKeys, options.fetchRange, lifecycle.signal);
      }
      if (needsAsyncLayerDiscovery(planned, discoveredLayers)) {
        loadDiscoveredLayer(planned, styleGeneration);
        return;
      }
      const target = discoveredLayers.get(layer.id) ?? layer;
      syncAnchoredLayer(map, layerSyncs, target, true, anchorId);
      mountedLayers.add(layer.id);
      failedLayerIds.delete(layer.id);
    } catch {
      failedLayerIds.add(layer.id);
      options.onError(layer.id, t("registrationFailed", { name: layer.name }));
    }
  };

  const registerLayers = (): void => {
    for (const planned of plannedLayers) {
      if (!map.getLayer(planned.anchorId)) {
        map.addLayer({ id: planned.anchorId, type: "background", layout: { visibility: "none" } });
      }
      if (visibilityById.get(planned.layer.id) === true) mountLayer(planned);
    }
    graticuleHandle?.dispose();
    graticuleHandle = graticuleConfig
      ? attachGraticulePreview(map, graticuleConfig.settings, { onNotice: options.onNotice })
      : null;
    if (!notifiedReady) {
      notifiedReady = true;
      options.onReady();
    }
    options.onStateChange?.();
  };

  map.on("error", (event) => {
    const previewError = event as PreviewMapError;
    const failedLayer = findErrorLayer(previewError, renderable, discoveredLayers);
    if (failedLayer) failedLayerIds.add(failedLayer.id);
    else if (!useBlankStyle) basemapFailed = true;
    options.onError(
      formatErrorSource(previewError, renderable, discoveredLayers),
      safeErrorMessage(previewError.error.message),
    );
    if (!styleReady && !usedBlankFallback && !previewError.sourceId) {
      usedBlankFallback = true;
      map.setStyle(createBlankMapStyle());
    }
  });

  map.on("style.load", () => {
    if (styleReady) return;
    styleReady = true;
    registerLayers();
  });

  const popup = new maplibregl.Popup({ closeButton: true, closeOnClick: false, maxWidth: "360px" });
  let activeIdentify: { items: IdentifiedFeatureItem[]; lngLat: maplibregl.LngLat } | null = null;

  const renderIdentifyPopup = (): void => {
    if (!activeIdentify) return;
    const { items, lngLat } = activeIdentify;
    const content = createFeatureInspectorElement(items, {
      lngLat,
      zoom: map.getZoom(),
      locale: getPreviewLocale(),
      canShareContext: options.canShareContext,
      canSendMessage: options.canSendMessage,
      onShareFeature: options.onShareFeature
        ? (item, title, mode) =>
            options.onShareFeature?.(item, title, mode, lngLat, readMapCamera(map))
        : undefined,
      onAnnounce: options.onAnnounce,
      onClose: () => {
        activeIdentify = null;
        popup.remove();
      },
    });
    popup.setLngLat(lngLat).setDOMContent(content);
    if (!popup.isOpen()) popup.addTo(map);
  };

  popup.on("close", () => {
    activeIdentify = null;
  });
  map.on("moveend", () => options.onCameraChange?.(readMapCamera(map)));
  map.on("click", (event) => {
    const items = collectClickedFeatures(
      map,
      event.point,
      layers,
      visibilityById,
      discoveredLayers,
    );
    if (items.length === 0) {
      activeIdentify = null;
      popup.remove();
      return;
    }
    activeIdentify = { items, lngLat: event.lngLat };
    renderIdentifyPopup();
  });

  map.once("remove", () => {
    lifecycle.abort();
    graticuleHandle?.dispose();
    graticuleHandle = null;
    attachedControls.dispose();
    activeIdentify = null;
    popup.remove();
    layerSyncs.clear();
    mountedLayers.clear();
    for (const key of pmtilesKeys) unregisterPMTilesArchive(key);
    for (const url of ownCogUrls) cogImages.delete(url);
    cogUrlByLayer.clear();
    maplibregl.removeProtocol(COG_PROTOCOL);
  });

  const setLayerVisible = (layerId: string, visible: boolean): boolean => {
    const planned = plannedById.get(layerId);
    if (!planned) return false;
    visibilityById.set(layerId, visible);

    if (styleReady) {
      if (planned.kind === "cog") {
        const cogLayerId = `${layerId}-cog-preview`;
        if (map.getLayer(cogLayerId)) {
          map.setLayoutProperty(cogLayerId, "visibility", visible ? "visible" : "none");
        } else if (visible) {
          mountLayer(planned);
        }
      } else if (mountedLayers.has(layerId)) {
        const target = discoveredLayers.get(layerId) ?? planned.layer;
        syncAnchoredLayer(map, layerSyncs, target, visible, planned.anchorId);
      } else if (visible) {
        mountLayer(planned);
      }
    }

    if (!visible && activeIdentify) {
      const remaining = filterIdentifyItemsAfterHide(activeIdentify.items, layerId);
      if (remaining) {
        if (remaining.length === 0) {
          activeIdentify = null;
          popup.remove();
        } else {
          activeIdentify = { ...activeIdentify, items: remaining };
          renderIdentifyPopup();
        }
      }
    }

    options.onStateChange?.();
    return true;
  };

  const zoomToLayer = (layerId: string): boolean => {
    const baseLayer = layers.find((candidate) => candidate.id === layerId);
    if (!baseLayer) return false;
    const bounds = getPreviewLayerBounds(
      discoveredLayers.get(layerId) ?? baseLayer,
      discoveredBounds,
    );
    if (!bounds) return false;
    fitMapToBounds(map, bounds);
    return true;
  };

  const jumpToBookmark = (bookmark: PreviewBookmarkItem): void => {
    flyToBookmarkCamera(map, bookmark);
    applyBookmarkLayerVisibility(
      plannedLayers,
      visibilityById,
      bookmark.visibleLayerIds,
      setLayerVisible,
    );
  };

  const retryFailed = (): boolean => {
    const toRetry = new Set(failedLayerIds);
    failedLayerIds.clear();

    if ((usedBlankFallback || basemapFailed) && !useBlankStyle) {
      styleGeneration += 1;
      styleReady = false;
      usedBlankFallback = false;
      basemapFailed = false;
      notifiedReady = false;
      graticuleHandle?.dispose();
      graticuleHandle = null;
      layerSyncs.clear();
      mountedLayers.clear();
      pendingAsync.clear();
      for (const id of toRetry) discoveredLayers.delete(id);
      for (const key of pmtilesKeys) unregisterPMTilesArchive(key);
      pmtilesKeys.clear();
      map.setStyle(resolveMapStyle(project.basemapStyleUrl));
      return true;
    }
    if (!styleReady) return false;

    for (const planned of plannedLayers) {
      const id = planned.layer.id;
      if (visibilityById.get(id) !== true || (!toRetry.has(id) && mountedLayers.has(id))) continue;
      if (planned.kind === "cog") {
        addCogLayer(planned, styleGeneration);
        continue;
      }
      layerSyncs.get(id)?.dispose();
      layerSyncs.delete(id);
      mountedLayers.delete(id);
      if (toRetry.has(id)) discoveredLayers.delete(id);
      if (planned.kind === "pmtiles") {
        resetFailedPMTilesArchive(planned.layer, plannedLayers, mountedLayers, pmtilesKeys);
        registerConsentPMTiles(planned.layer, pmtilesKeys, options.fetchRange, lifecycle.signal);
      }
      mountLayer(planned);
    }
    map.triggerRepaint();
    return false;
  };

  const closePopup = (): boolean => {
    if (!activeIdentify) return false;
    activeIdentify = null;
    popup.remove();
    return true;
  };

  return {
    map,
    setLayerVisible,
    previewLayerStyle(layerId, draft, mode) {
      const planned = plannedById.get(layerId);
      if (!planned) return false;
      return applyPreviewStyleToMap({
        map,
        planned,
        discoveredLayers,
        layerSyncs,
        mountedLayers,
        visible: visibilityById.get(layerId) === true,
        styleReady,
        draft,
        mode,
        groupOpacityMultiplier: computeGroupOpacityMultiplier(planned.layer, project.layerGroups),
      });
    },
    zoomToLayer,
    resetView: () => resetMapCamera(map, savedMapView),
    setSavedMapView: (view) => {
      savedMapView = { ...savedMapView, ...view };
    },
    getCameraState: () => readMapCamera(map),
    jumpToBookmark,
    retryFailed,
    getVisibilityMap: () => visibilityById,
    getDiscoveredBounds: () => discoveredBounds,
    closePopup,
    refreshPopup: () => {
      if (activeIdentify) renderIdentifyPopup();
    },
    refreshControlsLocale: () => attachedControls.updateLocale(),
  };
}
