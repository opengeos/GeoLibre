import { applyGroupEffects, type GeoLibreLayer, type GeoLibreProject } from "@geolibre/core";
import {
  createBlankMapStyle,
  createLayerSync,
  getRegisteredPMTilesArchive,
  isMapboxStyleUrl,
  resolveMapStyle,
  unregisterPMTilesArchive,
  type LayerSync,
} from "@geolibre/map/headless";
import type { RequestTransformFunction } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
import { loadCogPreview } from "./cog-preview";
import {
  collectClickedFeatures,
  createFeatureInspectorElement,
  type IdentifiedFeatureItem,
} from "./feature-inspector";
import { boundsFromCorners, getPreviewLayerBounds, type BoundsTuple } from "./layer-inspector";
import type { NetworkConsent } from "./network-consent";
import {
  discoverPreviewPMTilesLayer,
  isRegisteredPMTilesRequest,
  needsPMTilesDiscovery,
  pmtilesArchiveKey,
  previewPMTilesStyleLayerIds,
} from "./pmtiles-preview";
import { getPreviewLocale, previewI18n } from "./preview-i18n";
import {
  attachCogPreviewLayer,
  encodeRgbaPng,
  findErrorLayer,
  fitMapToBounds,
  formatErrorSource,
  moveNewLayersBeforeAnchor,
  planPreviewLayers,
  registerConsentPMTiles,
  resetFailedPMTilesArchive,
  resetMapCamera,
  safeErrorMessage,
  type PlannedPreviewLayer,
  type PreviewMapError,
} from "./render-helpers";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.render");

export interface PreviewRenderOptions {
  transformRequest: RequestTransformFunction;
  /** Consent-gated range reads, for PMTiles archives and COGs. */
  fetchRange: NetworkConsent["fetchRange"];
  onReady(): void;
  onError(source: string, message: string): void;
  /** A note about a layer that rendered with a caveat (e.g. an unknown colormap). */
  onNotice?(message: string): void;
  /** Fires when layer visibility, discovered bounds, or async layer state changes. */
  onStateChange?(): void;
  /** Screen-reader announcement callback. */
  onAnnounce?(message: string): void;
}

export interface PreviewMapController {
  map: maplibregl.Map;
  setLayerVisible(layerId: string, visible: boolean): boolean;
  zoomToLayer(layerId: string): boolean;
  resetView(): void;
  /** Retry failed style/layers. Returns true when an async style reload started. */
  retryFailed(): boolean;
  getVisibilityMap(): ReadonlyMap<string, boolean>;
  getDiscoveredBounds(): ReadonlyMap<string, BoundsTuple>;
  closePopup(): boolean;
  refreshPopup(): void;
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
    attributionControl: { compact: true },
    maplibreLogo: false,
    transformRequest,
  });

  let styleReady = false;
  let usedBlankFallback = useBlankStyle;
  let basemapFailed = false;
  let notifiedReady = false;
  let styleGeneration = 0;
  let asyncAttemptSeq = 0;

  const addCogLayer = async (
    planned: PlannedPreviewLayer,
    currentStyleGen: number,
  ): Promise<void> => {
    const { layer, anchorId } = planned;
    if (pendingAsync.has(layer.id)) return;
    const attemptToken = ++asyncAttemptSeq;
    pendingAsync.set(layer.id, attemptToken);
    failedLayerIds.delete(layer.id);
    try {
      const image = await loadCogPreview(layer, options.fetchRange, lifecycle.signal);
      if (lifecycle.signal.aborted || currentStyleGen !== styleGeneration) return;
      if (image.unknownColormap) {
        options.onNotice?.(
          t("unknownColormap", { name: layer.name, colormap: image.unknownColormap }),
        );
      }
      const bounds = boundsFromCorners(image.corners);
      if (bounds) {
        discoveredBounds.set(layer.id, bounds);
        options.onStateChange?.();
      }
      const png = await encodeRgbaPng(image.rgba, image.width, image.height);
      if (lifecycle.signal.aborted || currentStyleGen !== styleGeneration) return;
      const url = `${COG_PROTOCOL}://${(cogImageSequence += 1)}`;
      const previousUrl = cogUrlByLayer.get(layer.id);
      cogImages.set(url, png);
      ownCogUrls.add(url);
      attachCogPreviewLayer(
        map,
        layer,
        url,
        image.corners,
        visibilityById.get(layer.id) !== false,
        anchorId,
      );
      if (previousUrl) {
        cogImages.delete(previousUrl);
        ownCogUrls.delete(previousUrl);
      }
      cogUrlByLayer.set(layer.id, url);
      mountedLayers.add(layer.id);
      options.onStateChange?.();
    } catch (error) {
      if (lifecycle.signal.aborted || currentStyleGen !== styleGeneration) return;
      failedLayerIds.add(layer.id);
      options.onError(
        layer.name,
        safeErrorMessage(error instanceof Error ? error.message : String(error)),
      );
    } finally {
      if (pendingAsync.get(layer.id) === attemptToken) pendingAsync.delete(layer.id);
    }
  };

  const addDiscoveredPMTilesLayer = async (
    planned: PlannedPreviewLayer,
    currentStyleGen: number,
  ): Promise<void> => {
    const { layer, anchorId } = planned;
    if (pendingAsync.has(layer.id)) return;
    const attemptToken = ++asyncAttemptSeq;
    pendingAsync.set(layer.id, attemptToken);
    failedLayerIds.delete(layer.id);
    try {
      lifecycle.signal.throwIfAborted();
      registerConsentPMTiles(layer, pmtilesKeys, options.fetchRange, lifecycle.signal);
      const key = pmtilesArchiveKey(layer);
      const archive = key ? getRegisteredPMTilesArchive(key) : undefined;
      if (!archive) throw new Error(previewI18n.t("mcpPreview.pmtiles.archiveUnavailable"));
      const resolved = await discoverPreviewPMTilesLayer(layer, archive, lifecycle.signal);
      if (lifecycle.signal.aborted || currentStyleGen !== styleGeneration) return;
      const isVisible = visibilityById.get(layer.id) !== false;
      const visibleResolved: GeoLibreLayer = { ...resolved, visible: isVisible };
      let sync = layerSyncs.get(layer.id);
      if (!sync) {
        sync = createLayerSync(map);
        layerSyncs.set(layer.id, sync);
      }
      const beforeOrder = new Set(map.getLayersOrder());
      sync.sync([visibleResolved]);
      for (const id of previewPMTilesStyleLayerIds(visibleResolved)) {
        if (map.getLayer(id) && map.getLayer(anchorId)) map.moveLayer(id, anchorId);
      }
      moveNewLayersBeforeAnchor(map, beforeOrder, anchorId);
      discoveredLayers.set(layer.id, resolved);
      mountedLayers.add(layer.id);
      const bounds = getPreviewLayerBounds(resolved);
      if (bounds) discoveredBounds.set(layer.id, bounds);
      options.onStateChange?.();
    } catch (error) {
      if (lifecycle.signal.aborted || currentStyleGen !== styleGeneration) return;
      failedLayerIds.add(layer.id);
      options.onError(
        layer.name,
        safeErrorMessage(error instanceof Error ? error.message : String(error)),
      );
    } finally {
      if (pendingAsync.get(layer.id) === attemptToken) pendingAsync.delete(layer.id);
    }
  };

  const mountLayer = (planned: PlannedPreviewLayer): void => {
    const { layer, kind, anchorId } = planned;
    if (visibilityById.get(layer.id) !== true) return;
    try {
      if (kind === "cog") {
        void addCogLayer(planned, styleGeneration);
        return;
      }
      if (kind === "pmtiles") {
        registerConsentPMTiles(layer, pmtilesKeys, options.fetchRange, lifecycle.signal);
        if (needsPMTilesDiscovery(layer) && !discoveredLayers.has(layer.id)) {
          void addDiscoveredPMTilesLayer(planned, styleGeneration);
          return;
        }
      }
      const target = discoveredLayers.get(layer.id) ?? layer;
      let sync = layerSyncs.get(layer.id);
      if (!sync) {
        sync = createLayerSync(map);
        layerSyncs.set(layer.id, sync);
      }
      const beforeOrder = new Set(map.getLayersOrder());
      sync.sync([{ ...target, visible: true }]);
      moveNewLayersBeforeAnchor(map, beforeOrder, anchorId);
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
    if (!notifiedReady) {
      notifiedReady = true;
      options.onReady();
    }
    options.onStateChange?.();
  };

  map.on("error", (event) => {
    const previewError = event as PreviewMapError;
    const failedLayer = findErrorLayer(previewError, renderable);
    if (failedLayer) {
      failedLayerIds.add(failedLayer.id);
    } else if (!useBlankStyle) {
      basemapFailed = true;
    }
    options.onError(
      formatErrorSource(previewError, renderable),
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

  map.addControl(new maplibregl.NavigationControl(), "top-right");

  const popup = new maplibregl.Popup({
    closeButton: true,
    closeOnClick: false,
    maxWidth: "360px",
  });
  let activeIdentify: { items: IdentifiedFeatureItem[]; lngLat: maplibregl.LngLat } | null = null;

  const renderIdentifyPopup = (): void => {
    if (!activeIdentify) return;
    const content = createFeatureInspectorElement(activeIdentify.items, {
      lngLat: activeIdentify.lngLat,
      zoom: map.getZoom(),
      locale: getPreviewLocale(),
      onAnnounce: options.onAnnounce,
      onClose: () => {
        activeIdentify = null;
        popup.remove();
      },
    });
    popup.setLngLat(activeIdentify.lngLat).setDOMContent(content);
    if (!popup.isOpen()) popup.addTo(map);
  };

  popup.on("close", () => {
    activeIdentify = null;
  });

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
        const sync = layerSyncs.get(layerId);
        const target = discoveredLayers.get(layerId) ?? planned.layer;
        if (sync) {
          const beforeOrder = new Set(map.getLayersOrder());
          sync.sync([{ ...target, visible }]);
          moveNewLayersBeforeAnchor(map, beforeOrder, planned.anchorId);
        }
      } else if (visible) {
        mountLayer(planned);
      }
    }

    if (!visible && activeIdentify?.items.some((item) => item.layer.id === layerId)) {
      const remaining = activeIdentify.items.filter((item) => item.layer.id !== layerId);
      if (remaining.length === 0) {
        activeIdentify = null;
        popup.remove();
      } else {
        activeIdentify = { ...activeIdentify, items: remaining };
        renderIdentifyPopup();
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

  const retryFailed = (): boolean => {
    const toRetry = new Set(failedLayerIds);
    failedLayerIds.clear();

    if ((usedBlankFallback || basemapFailed) && !useBlankStyle) {
      styleGeneration += 1;
      styleReady = false;
      usedBlankFallback = false;
      basemapFailed = false;
      notifiedReady = false;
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
      if (visibilityById.get(id) !== true) continue;
      if (!toRetry.has(id) && mountedLayers.has(id)) continue;

      if (planned.kind === "cog") {
        void addCogLayer(planned, styleGeneration);
        continue;
      }
      const existingSync = layerSyncs.get(id);
      if (existingSync) {
        existingSync.dispose();
        layerSyncs.delete(id);
        mountedLayers.delete(id);
      }
      if (planned.kind === "pmtiles") {
        resetFailedPMTilesArchive(planned.layer, plannedLayers, mountedLayers, pmtilesKeys);
        registerConsentPMTiles(planned.layer, pmtilesKeys, options.fetchRange, lifecycle.signal);
        if (needsPMTilesDiscovery(planned.layer) && !discoveredLayers.has(id)) {
          void addDiscoveredPMTilesLayer(planned, styleGeneration);
          continue;
        }
      }
      mountLayer(planned);
    }
    map.triggerRepaint();
    return false;
  };

  return {
    map,
    setLayerVisible,
    zoomToLayer,
    resetView: () => resetMapCamera(map, project.mapView),
    retryFailed,
    getVisibilityMap: () => visibilityById,
    getDiscoveredBounds: () => discoveredBounds,
    closePopup() {
      if (!activeIdentify) return false;
      activeIdentify = null;
      popup.remove();
      return true;
    },
    refreshPopup() {
      if (activeIdentify) renderIdentifyPopup();
    },
  };
}
