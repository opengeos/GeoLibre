/**
 * Headless entry (`@geolibre/map/headless`): data loading + layer
 * synchronization without React, the zustand store, Cesium, or map controls.
 *
 * Feed a `GeoLibreLayer[]` to {@link createLayerSync}'s `sync()` whenever the
 * layer model changes; it diffs against the previous array and drives
 * MapLibre's addSource/addLayer through the same `syncLayer()` used by the
 * full app.
 */
import { installMapTransformCompat as _installMapTransformCompat } from "./map-transform-compat";
export { installMapTransformCompat } from "./map-transform-compat";

// Before any `Map` is constructed: re-expose `map.transform` for third-party
// code (notably @deck.gl/mapbox) that still reads it.
_installMapTransformCompat();

export { createLayerSync, type LayerSync } from "./headless-layer-sync";

// Data-loading helpers (COG / PMTiles protocols must be registered before use).
export {
  registerCogDemSource,
  encodeTerrariumDem,
  CogDemError,
  type CogDemErrorCode,
  type CogDemSourceRegistration,
} from "./cog-dem-source";
export { fetchWmtsTileBytes } from "./wmts-tile-protocol";
export {
  registerPMTilesArchive,
  registerPMTilesSource,
  registerPMTilesRangeSource,
  getRegisteredPMTilesArchive,
  unregisterPMTilesArchive,
  unregisterPMTilesSource,
  ensureRemotePMTilesArchive,
} from "./pmtiles-archive";
export { readRemotePMTilesInfo, readPMTilesArchiveInfo } from "./pmtiles-layer";
// Style engine outputs (standard MapLibre style-spec objects).
export {
  fillPaint,
  fillOutlineDrawn,
  linePaint,
  circlePaint,
  heatmapPaint,
  heatmapWeightMax,
  clusterCirclePaint,
  fillExtrusionPaint,
  rasterPaint,
} from "./style-mapper";
// Vector geometry/ID conventions shared by the paths above.
export {
  detectGeometryProfile,
  getLayerBounds,
  sourceId,
  fillLayerId,
  lineLayerId,
  circleLayerId,
} from "./geojson-loader";
export {
  buildGeneratedGeometry,
  buildInvertedMask,
  generatedGeometryForStyle,
  generatedGeometryKinds,
  lineDecorationColorValue,
  loadGeometryBuffer,
} from "./derived-geometry";
export {
  buildMapboxStyle,
  mapboxStyleToJson,
  type ExportableLayer,
  type MapboxStyleExportOptions,
  type MapboxStyleExportResult,
} from "./mapbox-style-export";
export {
  applyMapboxStyleImport,
  parseMapboxStyle,
  type MapboxStyleImportResult,
} from "./mapbox-style-import";
export { buildGeoLibreQueryStyle, geoLibreStyleSourceName } from "./query-param-style";
export {
  buildSld,
  type SldExportableLayer,
  type SldExportOptions,
  type SldExportResult,
} from "./sld-export";
export { OGC_SCALE_DENOMINATOR_AT_ZOOM_0 } from "./scale-denominator";
export { applySldImport, parseSld, type SldImportResult } from "./sld-import";
export {
  buildQml,
  type QmlExportableLayer,
  type QmlExportOptions,
  type QmlExportResult,
} from "./qml-export";
export { applyQmlImport, parseQml, type QmlImportResult } from "./qml-import";
export {
  isMapboxStyleUrl,
  loadMapboxStyle,
  mapboxAccessTokenFromStyleUrl,
  redactMapboxStyleUrl,
  resolveMapboxInternalUrl,
  transformMapboxStyle,
} from "./mapbox-style";
export {
  buildProtomapsBasemapStyle,
  evictOfflineBasemapStyle,
  getOfflineBasemapStyle,
  isOfflineBasemapSentinel,
  registerOfflineBasemapStyle,
  registerPersistentOfflineBasemapStyle,
  OFFLINE_BASEMAP_SENTINEL_PREFIX,
  PROTOMAPS_FLAVORS,
  type ProtomapsBasemapStyleOptions,
  type ProtomapsFlavor,
} from "./protomaps-basemap";
export {
  featuresIntersectingPolygon,
  selectionModeFromModifiers,
  type FeatureSelectionRequest,
  type FeatureSelectionShape,
} from "./feature-selection";
export { isPlaceholderLayer, placeholderMessage } from "./placeholders";
export { identifyStyleLayerIds } from "./identify-layer-ids";
export { styleLayerZoomRange } from "./layer-sync";
export { createIdentifyPopupElement, type IdentifyPopupOptions } from "./feature-popup";
export { createBlankMapStyle, resolveMapStyle } from "./basemap-style";
export { classifyLayer, layerKindSupport } from "./layer-kind";
export { MAPLIBRE_SUPPORTED_LAYER_KINDS } from "./maplibre-layer-kinds";
export {
  StreamingLayerController,
  type StreamingConnectionStatus,
  type StreamingLayerControllerCallbacks,
  type StreamingSubscriptionHandle,
  type StreamingTransportAdapters,
} from "./streaming-controller";
