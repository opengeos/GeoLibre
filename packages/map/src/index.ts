// Tile large local vector layers on a worker in the app (the published
// headless entry leaves this out and tiles inline).
import "./geojson-vt-worker-factory";

export { boundsCenter, focusSearchResult, searchBounds } from "./search-focus";
// The Mapbox, ArcGIS and Cesium canvases load when a map uses them. A value
// export of a canvas or its engine here would put that engine's code into the
// app's first view.
export const loadMapboxCanvas = () => import("./MapboxCanvas");
export const loadArcgisCanvas = () => import("./ArcgisCanvas");
export const loadCesiumCanvas = () => import("./CesiumCanvas");
export type { MapboxCanvasProps } from "./MapboxCanvas";
export type { ArcgisCanvasProps } from "./ArcgisCanvas";
export type { ArcgisEngine, ArcgisEngineMessages } from "./arcgis-engine";
export {
  ARCGIS_CAPABILITIES,
  ARCGIS_DECK_CAPABILITIES,
  CESIUM_CAPABILITIES,
  CESIUM_PANE_CAPABILITIES,
  MAPBOX_CAPABILITIES,
} from "./engine-capabilities";
export { arcgisSceneMode } from "./arcgis-scene-mode";
export {
  arcgisRasterEffect,
  arcgisUnsupportedStyleSettings,
  isArcgisSupportedLayer,
  type ArcgisUnsupportedStyleSetting,
} from "./arcgis-layers";
export {
  ARCGIS_BASEMAP_STYLES,
  DEFAULT_ARCGIS_BASEMAP,
  isArcgisBasemapStyle,
  planArcgisBasemap,
} from "./arcgis-basemap";
export { ARCGIS_SDK_CDN, ARCGIS_SDK_HOST, ARCGIS_SDK_VERSION } from "./arcgis-sdk";
export type { MapboxEngine } from "./mapbox-engine";
export { rendererCapabilities } from "./renderer-capabilities";
export { resolveMapCrs, type ResolvedMapCrs } from "./map-crs";
export { requestInitialMapCrsFrame } from "./active-map-crs";
export {
  WMTS_PROXY_PATH,
  WMTS_TILE_PROTOCOL,
  ensureWmtsTileProtocol,
  fetchWmtsTileBytes,
  setWmtsTileFetcher,
  type WmtsTileFetcher,
} from "./wmts-tile-protocol";
export {
  isMapboxSupportedLayer,
  mapboxUnsupportedStyleSettings,
  type MapboxUnsupportedStyleSetting,
} from "./mapbox-layers";
export { styleUsesUnsupportedSource } from "./gl-style-compiler";
export {
  MapCanvas,
  type MapCanvasIdentifyAllLabels,
  type MapCanvasIdentifyEditActions,
  type MapCanvasProps,
  type MapCanvasRasterIdentify,
  type MapCanvasRasterIdentifyResult,
} from "./MapCanvas";
export type { MapDiagnosticEvent } from "./map-diagnostic";
export type { PopupRankLabels } from "./feature-popup";
export {
  FEATURE_SELECTION_EVENT,
  featuresIntersectingPolygon,
  selectionModeFromModifiers,
  startFeatureSelection,
  type FeatureSelectionRequest,
  type FeatureSelectionShape,
} from "./feature-selection";
export {
  cancelActiveFeatureSelection,
  FEATURE_SELECTION_CANCEL_EVENT,
  FEATURE_SELECTION_FINISH_EVENT,
  FEATURE_SELECTION_UNDO_EVENT,
  finishFeatureSelection,
  getFeatureSelectionUiState,
  subscribeFeatureSelectionUiState,
  undoFeatureSelectionVertex,
  type FeatureSelectionUiState,
} from "./map-feature-selection";
export { MAX_MOBILE_PIXEL_RATIO, resolveMapPixelRatio } from "./mobile-pixel-ratio";
export {
  buildIdentifyQueryGeometry,
  isTouchIdentifyActive,
  queryIdentifyFeatures,
  sortIdentifyFeaturesByGeometryPriority,
  TOUCH_IDENTIFY_HIT_RADIUS_PX,
  type GeometryTypedFeature,
  type IdentifyQueryGeometry,
  type IdentifyScreenPoint,
} from "./touch-identify";
export { PANEL_RESIZE_END_EVENT, PANEL_RESIZE_START_EVENT } from "./map-resize";
export {
  SecondaryMapCanvas,
  type PaneLayerMirror,
  type SecondaryMapCanvasProps,
} from "./SecondaryMapCanvas";
export type { CesiumCanvasProps } from "./CesiumCanvas";
export {
  getPrimaryCesiumControlHost,
  resetPrimaryCesiumBuiltInControlState,
} from "./cesium-primary-state";
// Type-only: `cesium-widget-controls` statically imports `@cesium/widgets`, so
// a value export here would drag the widget chrome onto the 2D boot path that
// `CesiumCanvas`'s dynamic import exists to keep it off.
export type { CesiumWidgetControlLabels } from "./cesium-widget-controls";
export { isCesiumSupportedLayerType } from "./cesium-layer-records";
export type {
  CesiumPointCloudBridge,
  CesiumPointCloudSnapshot,
  CesiumPointCloudSummary,
} from "./cesium-layer-sync";
export type {
  PointCloudClassStyle,
  PointCloudClassStyleMap,
  PointCloudColorScheme,
} from "./cesium-point-cloud";
export type { PointCloudNodeRange } from "./cesium-point-cloud-stream";
export {
  classifyLayer,
  type LayerKind,
  type LayerKindSupport,
  type SupportedLayerKinds,
} from "./layer-kind";
export { arcgisVectorStyle } from "./vector-style";
export type { CesiumEngine, CesiumEngineOptions, CesiumSceneHandle } from "./cesium-engine";
export {
  applyMapViewToCamera,
  cameraFovy,
  canvasHeight,
  canvasWidth,
  cesiumPitchToMapLibreDeg,
  groundResolution,
  isSameView,
  mapLibrePitchToCesiumDeg,
  normalizeBearing,
  orthoWidthToZoom,
  rangeToZoom,
  readMapViewFromCamera,
  zoomToOrthoWidth,
  zoomToRange,
  zoomToSceneRange,
} from "./cesium-camera";
export {
  MAPLIBRE_CAPABILITIES,
  type BuiltInMapControl,
  type CameraIdleEvent,
  type FitBoundsOptions,
  type FlyToCamera,
  type IdentifiedFeature,
  type ManualPlacementOptions,
  type ExtentDrawingOptions,
  type MapExtent,
  type MapRenderSurface,
  type MapEngine,
  type MapEngineCapabilities,
} from "./map-engine";
export { imageBlobToDataUrl, isFullViewportMapCanvas } from "./map-capture";
export {
  MapController,
  createMapController,
  defaultBlankBackgroundColor,
  DEFAULT_BUILT_IN_CONTROL_VISIBILITY,
  TERRAIN_SETTINGS_EVENT,
  TERRAIN_SETTINGS_CLOSE_EVENT,
} from "./map-controller";
export {
  TerrainControl,
  DEFAULT_TERRAIN_EXAGGERATION,
  type TerrainControlOptions,
} from "./terrain-control";
export {
  CogDemError,
  encodeTerrariumDem,
  registerCogDemSource,
  type CogDemErrorCode,
  type CogDemFallback,
} from "./cog-dem-source";
export { createTerrariumFallback, type TerrariumFallbackOptions } from "./terrarium-fallback";
export {
  detectGeometryProfile,
  getLayerBounds,
  nativeLayerIdPrefix,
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
export { ResetBearingControl } from "./reset-bearing-control";
export { MapboxGlobeControl, type MapboxGlobeControlOptions } from "./mapbox-globe-control";
export { MaptoolkitLogoControl } from "./maptoolkit-logo-control";
export {
  LAYER_OPACITY_FOR_BLEND,
  blendModeForNativeLayer,
  blendSpecFor,
  installLayerBlendModes,
  isBlending,
  layerBlendModesSupported,
  resetLayerBlendModes,
  subscribeLayerBlendModeSupport,
  syncLayerBlendModes,
  type BlendConstants,
  type BlendSpec,
} from "./layer-blend-modes";
export { isPlaceholderLayer, placeholderMessage } from "./placeholders";
export {
  buildProtomapsBasemapStyle,
  registerOfflineBasemapStyle,
  registerPersistentOfflineBasemapStyle,
  evictOfflineBasemapStyle,
  isOfflineBasemapSentinel,
  OFFLINE_BASEMAP_SENTINEL_PREFIX,
  PROTOMAPS_FLAVORS,
  type ProtomapsFlavor,
  type ProtomapsBasemapStyleOptions,
} from "./protomaps-basemap";
export {
  isMapboxStyleUrl,
  loadMapboxStyle,
  MAPBOX_BASEMAP_STYLES,
  mapboxAccessTokenFromStyleUrl,
  redactMapboxStyleUrl,
  resolveMapboxInternalUrl,
  transformMapboxStyle,
} from "./mapbox-style";
export {
  ensureRemotePMTilesArchive,
  hasPMTilesArchive,
  registerPMTilesArchive,
  registerPMTilesRangeSource,
  unregisterPMTilesArchive,
  unregisterPMTilesSource,
} from "./pmtiles-archive";
export {
  nextSourceReloadRevision,
  normalizeSourceReloadRevision,
  setExternalDeckLayerOrderHandler,
} from "./layer-sync";
export {
  createPMTilesStoreLayer,
  pmtilesNativeLayerIds,
  readPMTilesArchiveInfo,
  readRemotePMTilesInfo,
  type PMTilesArchiveInfo,
  type PMTilesStoreLayerOptions,
} from "./pmtiles-layer";
export {
  buildMapboxStyle,
  mapboxStyleToJson,
  type ExportableLayer,
  type MapboxStyleExportOptions,
  type MapboxStyleExportResult,
} from "./mapbox-style-export";
export { buildGeoLibreQueryStyle, geoLibreStyleSourceName } from "./query-param-style";
export {
  applyMapboxStyleImport,
  parseMapboxStyle,
  type MapboxStyleImportResult,
} from "./mapbox-style-import";
export {
  buildSld,
  OGC_SCALE_DENOMINATOR_AT_ZOOM_0,
  type SldExportableLayer,
  type SldExportOptions,
  type SldExportResult,
} from "./sld-export";
export { applySldImport, parseSld, type SldImportResult } from "./sld-import";
export {
  buildQml,
  type QmlExportableLayer,
  type QmlExportOptions,
  type QmlExportResult,
} from "./qml-export";
export { applyQmlImport, parseQml, type QmlImportResult } from "./qml-import";
export { loadMarkerSvgImage, markerIconSizeValue, renderMarkerCanvas } from "./markers";
export {
  isArcGISImageServiceLayer,
  setWmsIdentifyFetcher,
  setWmsIdentifyProjectionResolver,
  type WmsIdentifyFetcher,
  type WmsIdentifyProjection,
  type WmsIdentifyProjectionResolver,
} from "./identify-sources";
export {
  StreamingLayerController,
  type StreamingConnectionStatus,
  type StreamingLayerControllerCallbacks,
  type StreamingSubscriptionHandle,
  type StreamingTransportAdapters,
} from "./streaming-controller";
export {
  createCachedCogRangeClient,
  getByteRangeCache,
  hasSensitiveAuthHeaders,
  MAX_CACHED_BYTE_RANGE_BYTES,
  parseHttpByteRangeHeader,
  setByteRangeCache,
  type ByteRangeCache,
  type ByteRangeCacheEntry,
  type ByteRangeCacheMeta,
  type CogClientResponseLike,
  type CogRangeClientLike,
} from "./range-cache";
export {
  buildGeoArrowBinaryData,
  buildGeoArrowDeckLayerDescriptor,
  buildGeoArrowDeckOptionsFromLayer,
  canRenderLayerWithGeoArrowDeck,
  evaluateGeoArrowBrushMask,
  getGeoArrowDeckOverlayHost,
  onGeoArrowDeckOverlayHostChange,
  parseCssColorRgba,
  releaseSharedGeoArrowDeckLayers,
  resolveGeoArrowPickedFeature,
  setGeoArrowDeckOverlayHost,
  syncSharedGeoArrowDeckLayers,
  triangulatePolygonRingsInto,
  type DeckBinaryAttribute,
  type DeckBinaryLinesSection,
  type DeckBinaryPointsSection,
  type DeckBinaryPolygonsSection,
  type GeoArrowBinaryData,
  type GeoArrowBinaryPaths,
  type GeoArrowBinaryPoints,
  type GeoArrowBinaryPolygons,
  type GeoArrowBrushPredicate,
  type GeoArrowDeckLayerDescriptor,
  type GeoArrowDeckOptions,
  type GeoArrowDeckOverlayHost,
  type RgbaTuple,
} from "./geoarrow-deck-layer";
export {
  buildColorRampLut,
  compileRasterGlslShader,
  compileRasterWgslShader,
  detectRasterGpuBackend,
  detectRasterGpuBackendAsync,
  evaluateRasterShaderCpu,
  packRasterShaderUniforms,
  parseBandMathExpression,
  spectralIndexFormula,
  type BandMathNode,
  type ContrastStretchMode,
  type RasterGpuBackend,
  type RasterShaderSpec,
  type SpectralIndexPreset,
} from "./raster-shader-pipeline";
export {
  disposeSharedRasterShaderHost,
  getSharedRasterShaderHost,
  packBandsToRgbaSlices,
  RasterShaderRuntimeHost,
  type RasterShaderHostCacheStats,
  type RasterShaderHostOptions,
  type RasterShaderRenderResult,
  type WebGl2ContextLike,
  type WebGpuBufferLike,
  type WebGpuCommandEncoderLike,
  type WebGpuDeviceLike,
  type WebGpuRenderPassEncoderLike,
  type WebGpuTextureLike,
} from "./raster-shader-host";
export {
  isValidPersistedShaderSpec,
  referencedBandsForShaderSpec,
  renderCogTileWithShader,
  resolveCogShaderSpec,
  unpackRgbaTileToBands,
} from "./cog-imagery";
