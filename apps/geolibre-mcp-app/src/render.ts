import { applyGroupEffects, type GeoLibreLayer, type GeoLibreProject } from "@geolibre/core";
import {
  createBlankMapStyle,
  createLayerSync,
  getRegisteredPMTilesArchive,
  isMapboxStyleUrl,
  registerPMTilesSource,
  resolveMapStyle,
  styleLayerZoomRange,
  unregisterPMTilesArchive,
  type LayerSync,
} from "@geolibre/map/headless";
import type { RequestTransformFunction } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
import { SharedPromiseCache } from "pmtiles";
import { loadCogPreview } from "./cog-preview";
import {
  collectClickedFeatures,
  createFeatureInspectorElement,
  type IdentifiedFeatureItem,
} from "./feature-inspector";
import { boundsFromCorners, getPreviewLayerBounds, type BoundsTuple } from "./layer-inspector";
import type { NetworkConsent } from "./network-consent";
import {
  ConsentPMTilesSource,
  decompressPreviewPMTiles,
  decompressPreviewPMTilesDirectory,
  discoverPreviewPMTilesLayer,
  isRegisteredPMTilesRequest,
  needsPMTilesDiscovery,
  pmtilesArchiveKey,
  pmtilesArchiveUrl,
  previewPMTilesStyleLayerIds,
} from "./pmtiles-preview";
import { getPreviewLocale, previewI18n } from "./preview-i18n";
import {
  encodeRgbaPng,
  findErrorLayer,
  fitMapToBounds,
  formatErrorSource,
  planPreviewLayers,
  prefersReducedMotion,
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
  const pendingAsync = new Set<string>();
  const failedLayerIds = new Set<string>();

  const pmtilesKeys = new Set<string>();
  const ensurePMTilesRegistered = (layer: GeoLibreLayer): void => {
    const key = pmtilesArchiveKey(layer);
    const url = pmtilesArchiveUrl(layer);
    if (!key || !url || pmtilesKeys.has(key)) return;
    registerPMTilesSource(
      new ConsentPMTilesSource(key, url, options.fetchRange, lifecycle.signal),
      {
        decompress: (buffer, compression) =>
          decompressPreviewPMTiles(buffer, compression, lifecycle.signal),
        cache: new SharedPromiseCache(16, undefined, (buffer, compression) =>
          decompressPreviewPMTilesDirectory(buffer, compression, lifecycle.signal),
        ),
      },
    );
    pmtilesKeys.add(key);
  };

  for (const { layer, kind } of plannedLayers) {
    if (kind === "pmtiles" && layer.visible) ensurePMTilesRegistered(layer);
  }

  const ownCogUrls = new Set<string>();
  const transformRequest: RequestTransformFunction = (url, resourceType) => {
    if (isRegisteredPMTilesRequest(url, pmtilesKeys)) return { url };
    if (ownCogUrls.has(url)) return { url };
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
  let notifiedReady = false;
  let styleGeneration = 0;

  const moveNewLayersBeforeAnchor = (beforeOrder: ReadonlySet<string>, anchorId: string): void => {
    if (!map.getLayer(anchorId)) return;
    for (const id of map.getLayersOrder()) {
      if (!beforeOrder.has(id) && id !== anchorId && map.getLayer(id)) {
        map.moveLayer(id, anchorId);
      }
    }
  };

  const addCogLayer = async (
    planned: PlannedPreviewLayer,
    currentStyleGen: number,
  ): Promise<void> => {
    const { layer, anchorId } = planned;
    if (pendingAsync.has(layer.id)) return;
    pendingAsync.add(layer.id);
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
      cogImages.set(url, png);
      ownCogUrls.add(url);
      const id = `${layer.id}-cog-preview`;
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
      const isVisible = visibilityById.get(layer.id) !== false;
      map.addSource(id, { type: "image", url, coordinates: image.corners });
      map.addLayer(
        {
          id,
          type: "raster",
          source: id,
          ...styleLayerZoomRange(layer.style),
          layout: { visibility: isVisible ? "visible" : "none" },
          paint: { "raster-opacity": layer.opacity, "raster-fade-duration": 0 },
        },
        map.getLayer(anchorId) ? anchorId : undefined,
      );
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
      pendingAsync.delete(layer.id);
    }
  };

  const addDiscoveredPMTilesLayer = async (
    planned: PlannedPreviewLayer,
    currentStyleGen: number,
  ): Promise<void> => {
    const { layer, anchorId } = planned;
    if (pendingAsync.has(layer.id)) return;
    pendingAsync.add(layer.id);
    failedLayerIds.delete(layer.id);
    try {
      lifecycle.signal.throwIfAborted();
      ensurePMTilesRegistered(layer);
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
      moveNewLayersBeforeAnchor(beforeOrder, anchorId);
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
      pendingAsync.delete(layer.id);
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
        ensurePMTilesRegistered(layer);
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
      moveNewLayersBeforeAnchor(beforeOrder, anchorId);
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
    if (failedLayer) failedLayerIds.add(failedLayer.id);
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

  const popup = new maplibregl.Popup({ closeButton: true, maxWidth: "360px" });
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
    popup.setLngLat(activeIdentify.lngLat).setDOMContent(content).addTo(map);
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
          moveNewLayersBeforeAnchor(beforeOrder, planned.anchorId);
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

  const resetView = (): void => {
    map.easeTo({
      center: project.mapView.center,
      zoom: project.mapView.zoom,
      bearing: project.mapView.bearing ?? 0,
      pitch: project.mapView.pitch ?? 0,
      duration: prefersReducedMotion() ? 0 : 450,
    });
  };

  const retryFailed = (): boolean => {
    const toRetry = new Set(failedLayerIds);
    failedLayerIds.clear();

    if (usedBlankFallback && !useBlankStyle) {
      styleGeneration += 1;
      styleReady = false;
      usedBlankFallback = false;
      notifiedReady = false;
      layerSyncs.clear();
      mountedLayers.clear();
      pendingAsync.clear();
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
      if (planned.kind === "pmtiles") {
        ensurePMTilesRegistered(planned.layer);
        if (needsPMTilesDiscovery(planned.layer) && !discoveredLayers.has(id)) {
          void addDiscoveredPMTilesLayer(planned, styleGeneration);
          continue;
        }
      }
      const existingSync = layerSyncs.get(id);
      if (existingSync) {
        existingSync.dispose();
        layerSyncs.delete(id);
        mountedLayers.delete(id);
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
    resetView,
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
