# GeoLibre Plugin API

## Interface

```typescript
import type { Feature, FeatureCollection, Geometry } from "geojson";
import type { IControl } from "maplibre-gl";
import type * as Proj4 from "proj4";

export type GeoLibreMapControlPosition =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

export type GeoLibreBuiltInMapControl =
  | "navigation"
  | "fullscreen"
  | "geolocate"
  | "globe"
  | "terrain"
  | "scale"
  | "attribution"
  | "logo"
  | "maptoolkit-logo"
  | "layer-control";

export interface GeoLibrePlugin {
  id: string;
  name: string;
  version: string;
  /**
   * Plugin API version or SemVer range this plugin supports (for example
   * `"^1.0.0"` or `">=1.0.0 <2.0.0"`), checked separately from the GeoLibre
   * application version before activation. Optional for backwards compatibility.
   */
  pluginApiVersion?: string;
  activeByDefault?: boolean;
  /**
   * Renderers this plugin supports. Defaults to `["maplibre"]`.
   * Engine-neutral plugins (e.g. catalog/service browsers that only write to
   * the GeoLibre store) or plugins with multi-engine adapters declare
   * `["maplibre", "cesium"]`; plugins that stay on the Style Spec surface the
   * two 2D engines share declare `["maplibre", "mapbox"]` (see "Supporting the
   * Mapbox renderer" below). The Plugins menu gates options against the active
   * renderer.
   */
  engines?: ("maplibre" | "mapbox" | "cesium" | "arcgis")[];
  /** Plugins in the same group cannot be active at the same time. */
  exclusiveGroup?: string;
  /** At least one name is required for handleUrlParameters to be called. */
  urlParameterNames?: string[];
  // Return (or resolve) false to refuse activation; the host then rolls back
  // the optimistic active state.
  activate: (app: GeoLibreAppAPI) => boolean | void | Promise<boolean | void>;
  deactivate: (app: GeoLibreAppAPI) => void;
  handleUrlParameters?: (
    app: GeoLibreAppAPI,
    params: URLSearchParams
  ) => void | Promise<void>;
  getMapControlPosition?: () => GeoLibreMapControlPosition;
  setMapControlPosition?: (
    app: GeoLibreAppAPI,
    position: GeoLibreMapControlPosition
  ) => boolean | void;
  getProjectState?: () => unknown;
  applyProjectState?: (app: GeoLibreAppAPI, state: unknown) => boolean | void;
  /**
   * The plugin saves its own panel open/collapsed state through
   * getProjectState/applyProjectState, so the project-restore pass must not
   * collapse its control.
   */
  restoresPanelCollapseState?: boolean;
  /**
   * The plugin's project state is project data, not a preference: every
   * project load calls applyProjectState, with undefined when the file has no
   * state for it, so the previous project's data is not carried over.
   */
  clearsStateOnProjectLoad?: boolean;
  /**
   * A workspace tool, not part of a project (e.g. the S3 Browser panel):
   * project loads and map swaps leave it running, and it is never saved in
   * the project's active plugins. Only for plugins with no map controls.
   */
  sessionScoped?: boolean;
}

// Resolved by app.getDeckGL(): GeoLibre's own deck.gl modules, so a plugin
// renders on the host's single instance instead of bundling its own copy.
export interface GeoLibreDeckGL {
  core: typeof import("@deck.gl/core");
  layers: typeof import("@deck.gl/layers");
  aggregationLayers: typeof import("@deck.gl/aggregation-layers");
  geoLayers: typeof import("@deck.gl/geo-layers");
  meshLayers: typeof import("@deck.gl/mesh-layers");
  mapbox: typeof import("@deck.gl/mapbox");
}

export interface GeoLibreLayerSummary {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  opacity: number;
}

export interface GeoLibreLayerGroupSummary {
  id: string;
  name: string;
  parentId: string | null; // null for a group at the panel root
  visible: boolean;
  opacity: number;
  collapsed: boolean;
}

export interface GeoLibreSelection {
  layerId: string | null;
  features: Feature<Geometry | null>[];
}

export type GeoLibreActiveMapTool = "identify" | "feature-selection" | "geo-editor" | null;

export interface GeoLibreRasterWindowOptions {
  bounds: [number, number, number, number]; // WGS84 [west, south, east, north]
  width?: number; // sample grid, default 32
  height?: number;
  band?: number; // 1-based, default 1
  signal?: AbortSignal;
}

export interface GeoLibreRasterWindowReading {
  values: number[]; // row-major, width * height, nodata included
  width: number;
  height: number;
  band: number;
  nodata: number | null;
  overviewLevel: number;
}

// An excerpt: the full interface, with every optional method, is in
// packages/plugins/src/types.ts.
export interface GeoLibreAppAPI {
  // Canonical host plugin API version (for example "1.0.0"), independent of the
  // GeoLibre application version. See "API versioning and deprecation policy".
  getPluginApiVersion?: () => string;
  setBasemap: (styleUrl: string) => void;
  addGeoJsonLayer: (
    name: string,
    data: FeatureCollection,
    sourcePath?: string
  ) => string;
  // Replace a GeoJSON layer's features in place, or remove a layer.
  // See "Updating and removing layers".
  updateGeoJsonLayer?: (layerId: string, data: FeatureCollection) => boolean;
  removeLayer?: (layerId: string) => void;
  listLayers?: () => GeoLibreLayerSummary[];
  getLayerFeatures?: (layerId: string) => Feature<Geometry | null>[];
  // Dress a layer with an SLD, QML or Mapbox GL style. See "Layer styles".
  importLayerStyle?: (
    layerId: string,
    text: string
  ) => GeoLibreImportLayerStyleResult;
  // Show or hide a layer like the Layers panel's eye. See "Layer visibility".
  setLayerVisibility?: (layerId: string, visible: boolean) => void;
  getSelectedFeatures?: () => Feature<Geometry | null>[];
  getSelectedLayerId?: () => string | null;
  // Sample a raster layer over a geographic window. See "Sampling raster
  // values" below.
  readRasterWindow?: (
    layerId: string,
    options: GeoLibreRasterWindowOptions
  ) => Promise<GeoLibreRasterWindowReading | null>;
  getDrawnFeatures?: () => Feature<Geometry | null>[];
  onSelectionChange?: (
    callback: (selection: GeoLibreSelection) => void
  ) => () => void;
  getActiveMapTool?: () => GeoLibreActiveMapTool;
  onActiveMapToolChange?: (
    callback: (tool: GeoLibreActiveMapTool) => void
  ) => () => void;
  // GeoEditor sessions on a layer. See "GeoEditor sessions".
  getEditSessionLayerId?: () => string | null;
  onEditSessionChange?: (
    callback: (change: GeoLibreEditSessionChange) => void
  ) => () => void;
  startEditSession?: (layerId: string) => Promise<boolean>;
  // Native raster/tile layers (see "Raster and tile layers" below). Each
  // returns the new layer's id and the layer appears in the Layers panel and
  // persists with the project, like addGeoJsonLayer does for vector data.
  addTileLayer?: (
    name: string,
    url: string,
    options?: GeoLibreTileLayerOptions
  ) => string;
  addWmtsLayer?: (
    name: string,
    url: string,
    options?: GeoLibreTileLayerOptions
  ) => string;
  addVectorTileLayer?: (
    name: string,
    url: string,
    options: GeoLibreVectorTileLayerOptions
  ) => string;
  addPMTilesLayer?: (
    name: string,
    url: string,
    options?: GeoLibrePMTilesLayerOptions
  ) => Promise<string>;
  setLayerRequestHeaders?: (
    layerId: string,
    headers: Record<string, string> | null
  ) => boolean;
  setUrlRequestHeaders?: (
    urlPrefix: string,
    headers: Record<string, string> | null
  ) => void;
  setLayerCapabilities?: (
    layerId: string,
    capabilities: Partial<LayerCapabilityFlags>
  ) => boolean;
  setLayerPopup?: (layerId: string, popup: LayerPopupConfig | null) => boolean;
  listLayerLibrary?: () => Promise<GeoLibreLayerLibraryItem[]>;
  addLayerFromLibrary?: (
    entryId: string,
    options?: GeoLibreAddLayerFromLibraryOptions
  ) => Promise<string>;
  addWmsLayer?: (name: string, options: GeoLibreWmsLayerOptions) => string;
  addWfsLayer?: (name: string, options: GeoLibreWfsLayerOptions) => Promise<string>;
  // Native client-side COG (reads the GeoTIFF directly; band/rescale/colormap/
  // nodata controls). Resolves with the new layer's id (see "Raster and tile
  // layers" below).
  addCogLayer?: (
    name: string,
    url: string,
    options?: GeoLibreCogLayerOptions
  ) => Promise<string>;
  // Zarr through the host's own @carbonplan/zarr-layer instance, with
  // crs/proj4 reprojection (see "Zarr layers" below).
  addZarrLayer?: (
    name: string,
    url: string,
    options: GeoLibreZarrLayerOptions
  ) => Promise<string>;
  // LAS/LAZ/COPC/EPT through the host's own LiDAR layer. Resolves with the new
  // layer's id (see "Point cloud layers" below).
  addPointCloudLayer?: (
    source: string | File | ArrayBuffer | Uint8Array,
    options?: GeoLibrePointCloudLayerOptions
  ) => Promise<string>;
  // Apache Iceberg table (metadata JSON URL) through the host's Iceberg reader.
  // Resolves with the new layer's id (see "Iceberg layers" below).
  addIcebergLayer?: (
    url: string,
    options?: GeoLibreIcebergLayerOptions
  ) => Promise<string>;
  setZarrLayerSelector?: (
    layerId: string,
    // import type { ZarrLayerSelector } from "@geolibre/core";
    selector: ZarrLayerSelector
  ) => Promise<boolean>;
  // Click-to-value / region statistics on a Zarr layer (see "Zarr layers").
  queryZarrLayer?: (
    layerId: string,
    geometry: GeoLibreZarrQueryGeometry,
    selector?: GeoLibreZarrQuerySelector,
    options?: GeoLibreZarrQueryOptions
  ) => Promise<GeoLibreZarrQueryResult | null>;
  // Register a layer the plugin added to the map itself, so it appears in the
  // Layers panel (see "Custom (WebGL) layers and paint ownership" below).
  registerExternalNativeLayer?: (
    layer: GeoLibreExternalNativeLayerRegistration
  ) => void;
  unregisterExternalNativeLayer?: (id: string) => void;
  // Layers-panel groups (folders). See "Layer groups" below.
  addLayerGroup?: (name?: string, layerIds?: string[]) => string;
  listLayerGroups?: () => GeoLibreLayerGroupSummary[];
  moveLayersToGroup?: (
    layerIds: string[],
    groupId: string | null,
    beforeLayerId?: string
  ) => void;
  moveLayerGroupToGroup?: (id: string, parentId: string | null) => void;
  removeLayerGroup?: (id: string) => void;
  // Time Slider adapters (see "Driving a layer's own time dimension" below).
  registerTemporalLayer?: (
    layerId: string,
    adapter: TemporalLayerAdapter,
    options?: { bind?: boolean }
  ) => () => void;
  unregisterTemporalLayer?: (layerId: string) => void;
  // See "Activating and deactivating other plugins" below.
  activatePlugin?: (pluginId: string, state?: unknown) => Promise<boolean>;
  deactivatePlugin?: (pluginId: string) => boolean;
  getActiveBasemap: () => string;
  onBasemapChange: (callback: (styleUrl: string) => void) => () => void;
  fetchArrayBuffer?: (url: string) => Promise<ArrayBuffer>;
  // Presign private S3 objects through a configured connection (see "Reading S3 objects").
  resolveReadableUrl?: (url: string, signal?: AbortSignal) => Promise<string>;
  // Save plugin output through the host's browser or native file dialog.
  exportTextFile?: (
    filename: string,
    content: string,
    options?: GeoLibreFileDialogOptions
  ) => void;
  // Save binary plugin output (`Blob` or `Uint8Array`) through the host's
  // native or browser file dialog. Resolves to the saved path/name, or null
  // when the user cancels on desktop or in browsers with the File System Access
  // picker (`showSaveFilePicker`); browsers using the download fallback cannot
  // detect cancellation and resolve to the file name unless `promptName` is
  // cancelled first.
  saveBinaryFile?: (
    filename: string,
    data: Blob | Uint8Array,
    options?: GeoLibreFileDialogOptions
  ) => Promise<string | null>;
  // Convert WGS84 GeoJSON to GeoParquet with the host's established writer.
  // The filename is a base name without an extension.
  exportGeoParquetFile?: (
    filename: string,
    data: FeatureCollection
  ) => Promise<string | null>;
  // Desktop only: fetch through the native client (see "Signing in with a session cookie").
  nativeFetch?: typeof globalThis.fetch;
  fitBounds?: (bounds: [number, number, number, number]) => void;
  // Frame a store layer, as the Layers panel's zoom-to does; false when its
  // extent is unknown. On the globe a layer still loading is framed once loaded.
  fitLayer?: (layerId: string) => boolean;
  // The extent the primary map currently shows, [west, south, east, north] in
  // degrees, on either renderer. The engine-neutral replacement for
  // getMap()?.getBounds() — see "Reading the viewport" below.
  getViewBounds?: () => [number, number, number, number] | null;
  getMap?: () => import("maplibre-gl").Map | null;
  registerMapProtocol?: (scheme: string, load: import("maplibre-gl").AddProtocolAction) => () => void;
  // The active primary renderer, including while its canvas is being replaced.
  getMapRenderer?: () => "maplibre" | "mapbox" | "cesium" | "arcgis";
  // The CRS the map is drawn in ({ id, code, wmsSrs? }), or null on the default
  // Web Mercator map or globe, and the change notice. See "Reading the map CRS".
  getMapCrs?: () => { id: string; code: string; wmsSrs?: string } | null;
  onMapCrsChange?: (
    listener: (crs: { id: string; code: string; wmsSrs?: string } | null) => void,
  ) => () => void;
  // The native mapbox-gl map, only while Mapbox is the primary renderer; null
  // otherwise. Built-in plugins read the 2D map through getStyleMap(app), which
  // falls back to this when getMap() is null — see "Supporting the Mapbox
  // renderer" below.
  getMapboxMap?: () => import("mapbox-gl").Map | null;
  // The mapbox-gl namespace and the access token, only while Mapbox is the
  // primary renderer, for a plugin that must construct Mapbox classes or a
  // second Mapbox map.
  getMapboxGl?: () => typeof import("mapbox-gl").default | null;
  getMapboxAccessToken?: () => string | null;
  // The primary ArcGIS MapView or SceneView, or null on another renderer.
  // The shared deck overlay hosts flat maps and local scenes only.
  getArcgisView?: () => ReturnType<
    import("@geolibre/map").ArcgisEngine["getView"]
  >;
  // The MapLibre-shaped map controls receive on ArcGIS, or null on another
  // renderer. Its style calls are recorded, not drawn by the SDK: the host
  // draws the store layers they mirror and GeoJSON overlays itself (see
  // docs/arcgis-renderer.md, "Plugin controls"). Built-in plugins read it
  // through getControlMap(app) in style-map.ts.
  getArcgisControlMap?: () => import("maplibre-gl").Map | null;
  // The same recording map on the primary Cesium globe, or null on another
  // renderer and in a split pane: mirrored store layers draw through the
  // globe's layer sync and other GeoJSON overlays as ground-clamped entities
  // (see docs/cesium-renderer.md, "Plugin controls"). Custom layers throw.
  // Built-in plugins read it through getControlMap(app) as well.
  getCesiumControlMap?: () => import("maplibre-gl").Map | null;
  // The primary Cesium globe's scene (namespace, widget, scene, camera, clock,
  // canvas, readView), or null when the primary map is not a globe. The globe's
  // counterpart to getMap for plugins that declare engines: ["maplibre", "cesium"].
  getCesiumScene?: () => import("@geolibre/map").CesiumSceneHandle | null;
  addMapControl: (
    control: IControl,
    position?: GeoLibreMapControlPosition
  ) => boolean;
  removeMapControl: (control: IControl) => void;
  // The host's existing menu panels. See "Built-in control panels" below.
  openControlPanel?: {
    (id: "minimap", options: GeoLibreMinimapOptions): void;
    (id: "measure", options: GeoLibreMeasureOptions): void;
    (id: GeoLibreControlPanelId): void;
  };
  closeControlPanel?: (id: GeoLibreControlPanelId) => void;
  isControlPanelVisible?: (id: GeoLibreControlPanelId) => boolean;
  // Note: showing the "terrain" control (visible: true) also switches 3D
  // terrain on, mirroring the Controls menu so the user doesn't have to click
  // the control button as a second step. Hiding it turns terrain back off.
  setBuiltInMapControlVisible: (
    control: GeoLibreBuiltInMapControl,
    visible: boolean
  ) => boolean;
  getBuiltInMapControlPosition: (
    control: GeoLibreBuiltInMapControl
  ) => GeoLibreMapControlPosition;
  setBuiltInMapControlPosition: (
    control: GeoLibreBuiltInMapControl,
    position: GeoLibreMapControlPosition
  ) => boolean;
  getDeckGL?: () => Promise<GeoLibreDeckGL>;
  // This plugin's layers on the shared interleaved deck.gl overlay (see below).
  setDeckLayers?: (layers: import("@deck.gl/core").Layer[]) => void;
  // Record the live map to a video (see "Recording the map" below).
  startMapRecording?: (options?: {
    fps?: number;
    title?: string;
    caption?: string;
    maxSeconds?: number;
  }) => Promise<{
    stop: () => Promise<GeoLibreMapRecording>;
    finished: Promise<GeoLibreMapRecording>;
  }>;
  getProj4?: () => Promise<typeof Proj4>;
  // The host's own maplibre-gl-lidar module (see "Point cloud layers" below).
  getMaplibreGlLidar?: () => Promise<typeof import("maplibre-gl-lidar")>;
  // Right-sidebar panels (see "Right sidebar panels" below).
  registerRightPanel?: (panel: GeoLibreRightPanelRegistration) => () => void;
  unregisterRightPanel?: (id: string) => void;
  openRightPanel?: (id: string) => boolean;
  collapseRightPanel?: (id: string) => void;
  closeRightPanel?: (id: string) => void;
  getActiveRightPanel?: () => string | null;
  setActiveRightPanelDock?: (dock: GeoLibreRightPanelDock) => void;
  getActiveRightPanelDock?: () => GeoLibreRightPanelDock | null;
  // Localization (see "Following the app language" below).
  getLocale?: () => string;
  onLocaleChange?: (listener: (locale: string) => void) => () => void;
  translate?: (
    key: string,
    defaultValue: string,
    params?: Record<string, string | number>
  ) => string;
  registerTranslations?: (
    resources: Record<string, Record<string, string>>
  ) => void;
  // Credential storage (see "Saving credentials" below).
  credentials?: GeoLibrePluginCredentials;
  // OAuth authorization-code sign-in (see "Signing in with OAuth" below).
  getOAuthRedirectUri?: () => string;
  authorizeInPopup?: (
    authorizationUrl: string,
    options?: { timeoutMs?: number; issuer?: string }
  ) => Promise<string>;
  // Top toolbar menus (see "Toolbar menus" below).
  registerToolbarMenu?: (menu: GeoLibreToolbarMenu) => () => void;
  unregisterToolbarMenu?: (id: string) => void;
  // Items in the built-in menus (see "Adding items to built-in menus" below).
  registerMenuContribution?: (
    contribution: GeoLibreMenuContribution
  ) => () => void;
  unregisterMenuContribution?: (id: string) => void;
  // Typed processing tools backed by any engine (see "Processing providers" below). API 1.2.0.
  registerProcessingProvider?: (provider: ProcessingToolProvider) => () => void;
  // Host-runtime only: call the processing sidecar with the launch token attached. API 1.2.0.
  fetchSidecar?: (path: string, init?: RequestInit) => Promise<Response>;
  // Files dropped on the map (see "Receiving dropped files" below).
  registerFileHandler?: (handler: GeoLibreFileHandler) => () => void;
  unregisterFileHandler?: (id: string) => void;
  // Floating panels (see "Floating panels" below).
  registerFloatingPanel?: (
    panel: GeoLibreFloatingPanelRegistration
  ) => () => void;
  unregisterFloatingPanel?: (id: string) => void;
  openFloatingPanel?: (id: string) => boolean;
  closeFloatingPanel?: (id: string) => void;
  getOpenFloatingPanels?: () => string[];
  // AI Assistant tools and guidance (see "Assistant tools" below).
  registerAssistantTool?: (tool: Tool) => () => void;
  registerAssistantToolSpec?: (spec: AssistantToolSpec) => () => void;
  registerAssistantGuidance?: (text: string) => () => void;
}

// A getter re-reads the label on every render (see "Toolbar menus" below).
export type GeoLibreToolbarLabel = string | (() => string);

export interface GeoLibreToolbarMenu {
  id: string;
  label: GeoLibreToolbarLabel;
  icon?: string; // URL or data: URI
  items: GeoLibreToolbarMenuItem[];
}

export type GeoLibreToolbarMenuItem =
  | {
      type?: "action";
      id: string;
      label: GeoLibreToolbarLabel;
      icon?: string;
      disabled?: boolean;
      onSelect: () => void;
    }
  | {
      type: "submenu";
      id: string;
      label: GeoLibreToolbarLabel;
      icon?: string;
      items: GeoLibreToolbarMenuItem[];
    }
  | { type: "separator"; id?: string };

export interface GeoLibreDroppedFileInfo {
  name: string;
  path?: string; // relative path, only for a file inside a dropped folder
  size: number;
  entries?: string[]; // paths inside the archive, only for a readable .zip
}

export interface GeoLibreDroppedFile extends GeoLibreDroppedFileInfo {
  arrayBuffer: () => Promise<ArrayBuffer>;
  text: () => Promise<string>;
}

export interface GeoLibreFileHandler {
  id: string;
  name: string; // shown in the drop status message
  extensions: string[]; // cheap pre-filter, e.g. [".zip", ".xml"]
  claim: (
    files: GeoLibreDroppedFileInfo[]
  ) => GeoLibreDroppedFileInfo[] | Promise<GeoLibreDroppedFileInfo[]>;
  open: (files: GeoLibreDroppedFile[]) => void | Promise<void>;
}

export interface GeoLibreMenuContribution {
  id: string;
  menu: "addData" | "processing" | "controls";
  items: GeoLibreToolbarMenuItem[];
}

export interface GeoLibreFloatingPanelRegistration {
  id: string;
  // A getter makes the title re-localize live on language changes: it is
  // re-evaluated on every getFloatingPanel() call, so it picks up the current
  // language without re-registering the panel. Caveat: the registry itself
  // does not subscribe to i18n events, so the getter is only re-run when a
  // consumer re-reads the panel. In practice every host component that renders
  // the title also calls useTranslation(), whose languageChanged re-render
  // re-reads the panel as a side effect; a host that reads the title without
  // that subscription would show a stale title after a language switch until
  // the next registry mutation, and must re-read the panel itself on language
  // change. A plain string is frozen at registration time.
  title: string | (() => string);
  icon?: string; // URL or data: URI
  defaultWidth?: number;
  defaultHeight?: number; // omitted: the card sizes to its content
  position?: GeoLibreMapControlPosition; // corner it first opens at, default "top-left"
  render: (container: HTMLElement) => void | (() => void);
  onOpen?: () => void;
  onClose?: () => void;
}

export type GeoLibreRightPanelDock =
  | "left-of-layers" // left of the Layers panel
  | "right-of-layers" // between the Layers panel and the map
  | "left-of-style" // between the map and the Style panel
  | "right-of-style" // right of the Style panel
  | "replace-style" // share the Style sidebar's single rail (shared-rail mode, default)
  | "replace-layers"; // share the Layers sidebar's single rail (shared-rail mode)

export interface GeoLibreRightPanelRegistration {
  id: string;
  // A getter makes the title re-localize live on language changes: it is
  // re-evaluated on every getRightPanel() call, so it picks up the current
  // language without re-registering the panel. Caveat: the registry itself
  // does not subscribe to i18n events, so the getter is only re-run when a
  // consumer re-reads the panel. In practice every host component that renders
  // the title also calls useTranslation(), whose languageChanged re-render
  // re-reads the panel as a side effect; a host that reads the title without
  // that subscription would show a stale title after a language switch until
  // the next registry mutation, and must re-read the panel itself on language
  // change. A plain string is frozen at registration time.
  title: string | (() => string);
  /** Initial dock position; "replace-style" (default). */
  dock?: GeoLibreRightPanelDock;
  /** Optional rail icon: a URL or data: URI rendered as an image. */
  icon?: string;
  /** Preferred expanded width in px (desktop only; host-clamped). */
  defaultWidth?: number;
  /** Deactivate the owning plugin when the user closes the panel. */
  deactivatePluginOnClose?: boolean;
  /** Fill the panel body with your own DOM. May return a cleanup function. */
  render: (container: HTMLElement) => void | (() => void);
  onOpen?: () => void;
  onCollapse?: () => void;
  onClose?: () => void;
  /** Called only on an explicit close, not when another panel displaces it. */
  onExplicitClose?: () => void;
}
```

## Register a plugin

```typescript
import { PluginManager } from "@geolibre/plugins";

const manager = new PluginManager();
manager.register(myPlugin);
manager.activate("my-plugin", appApi);
```

## Add a built-in plugin (in this repository)

Built-in plugins ship with GeoLibre itself. Most plugins do **not** need to be
built in — see [External plugins](#external-plugins) to ship one without forking
GeoLibre. To add one to this repository:

1. Add its metadata to `packages/plugins/src/builtin-plugin-metadata.ts` with
   an id, name, version, menu category, supported engines, and declared hooks.
   Include a default control position if the plugin exposes position hooks.
   This catalog is available before implementations are loaded.

2. Create a plugin file in `packages/plugins/src/plugins/`. Reuse the catalog
   metadata so the implementation and lazy registration share one definition.

   ```typescript
   import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
   import { builtInPluginProperties } from "../builtin-plugin-metadata";

   export const myPlugin: GeoLibrePlugin = {
     ...builtInPluginProperties("my-plugin"),
     activate: (app: GeoLibreAppAPI) => {
       app.setBasemap("https://example.com/style.json");
     },
     deactivate: () => {
       /* basemap remains until the user changes it */
     },
   };
   ```

   Basemap plugins deliberately leave the style they applied in place on
   deactivate — the built-in `osm-basemap` and `carto-light` plugins do the
   same, since reverting the map under the user would be more surprising than
   keeping what they last selected. Plugins that add controls, listeners, or
   layers must undo them in `deactivate()`.

3. Export it from `packages/plugins/src/index.ts` for SDK consumers.

   ```typescript
   export { myPlugin } from "./plugins/my-plugin";
   ```

4. Add a dynamic import to the module registry in
   `packages/plugins/src/builtin-plugins.ts`, following its existing entries.
   Add the plugin's export to both the load and peek selector tables. Plugins
   exported from the same implementation file share one module loader.
   `BUILT_IN_PLUGINS` derives registration descriptors from the catalog;
   `usePlugins.ts` registers them through `manager.registerLazy`.

5. Run `npm run plugins:docs` and the built-in contract tests. The contract
   suite imports each implementation and checks its metadata, actual hooks,
   and initial control position against the catalog. Host helpers that need
   runtime state prepare the plugin through `manager.runPluginHelper` before
   creating controls. Use specific package entrypoints for host imports.

For a MapLibre control plugin, add the package dependency, then call
`app.addMapControl(control, "top-left")` in `activate()` and
`app.removeMapControl(control)` in `deactivate()`. If the control's npm package
ships its own stylesheet, import that stylesheet in
`apps/geolibre-desktop/src/main.tsx`, alongside the existing
`maplibre-gl-*/style.css` imports. That is only for a dependency's own CSS —
any app-specific fixes on top of it belong in `index.css`, as described under
[Styling third-party controls](#styling-third-party-controls) below.

Built-in MapLibre controls such as Navigation, Fullscreen, Geolocate, Globe,
Terrain, Scale, Attribution, and Logo are toggled from the desktop app's
Controls menu, which also opens Search, a standalone place search panel backed
by the Components plugin. Keep project-specific controls such as Layer Control
and Components in the Plugins menu when they use the plugin API or need plugin
lifecycle behavior.

The Components plugin wraps `maplibre-gl-components` controls and wires their
layer events into the GeoLibre store. It provides Add Data shortcuts for
FlatGeobuf, PMTiles, Zarr, LiDAR, and Gaussian splats, while raster COG and
GeoTIFF layers can also be added through the standard Add Raster Layer dialog.

### Styling third-party controls

If a third-party MapLibre control needs app-specific styling fixes, add scoped
overrides in `apps/geolibre-desktop/src/index.css` instead of editing files in
`node_modules`. Keep selectors limited to the plugin's control class. For
example, GeoEditor toolbar buttons need a local override because MapLibre's
default control button CSS can override their flex centering:

```css
.geo-editor-control .geo-editor-tool-button {
  align-items: center;
  display: flex !important;
  justify-content: center;
  line-height: 0;
  padding: 0;
}

.geo-editor-control .geo-editor-tool-button svg {
  display: block;
  flex: 0 0 auto;
  margin: 0;
}
```

Run `npm run build` and `pre-commit run --files <changed files>` before
submitting the change. If you also touched pages under `docs/`, build the site — CI runs
`zensical build --strict`, so a broken link or a page missing from the
`mkdocs.yml` `nav` fails the build. See
[Contributing](contributing.md#documentation) for both gates in full.

## Built-in plugins

A selection of the built-in plugins:

| ID                            | Description                                                                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `osm-basemap`                 | OpenFreeMap Liberty style                                                                                                                                                     |
| `carto-light`                 | CARTO Positron GL style                                                                                                                                                       |
| `maplibre-gl-basemap-control` | Adds a MapLibre basemap picker                                                                                                                                                |
| `maplibre-gl-components`      | Adds the MapLibre Components control grid and panels for FlatGeobuf, COG, PMTiles, Zarr, LiDAR, and Gaussian splats                                                           |
| `maplibre-gl-geo-editor`      | Adds GeoEditor drawing controls                                                                                                                                               |
| `maplibre-gl-dimensions`      | Adds Dimension tools (linear/angular CAD-style dimension lines, with optional vertex snapping)                                                                                |
| `maplibre-gl-geoagent`        | Adds GeoAgent map assistant controls                                                                                                                                          |
| `maplibre-gl-usgs-lidar`      | Searches and streams USGS 3DEP LiDAR point clouds                                                                                                                             |
| `geolibre-ign-lidar-hd`       | Searches IGN LiDAR HD tile coverage (WFS) and downloads point cloud (COPC LAZ) files. Its live-network test is opt-in via `RUN_LIVE_TESTS` (see `tests/ign-lidar-hd.test.ts`) |
| `maplibre-gl-streetview`      | Adds street view controls                                                                                                                                                     |
| `maplibre-gl-swipe`           | Adds map swipe controls                                                                                                                                                       |

## Example plugin

```typescript
import type { GeoLibreAppAPI, GeoLibrePlugin } from "@geolibre/plugins";

export const myPlugin: GeoLibrePlugin = {
  id: "my-plugin",
  name: "My Plugin",
  version: "0.1.0",
  activate(app: GeoLibreAppAPI) {
    app.setBasemap("https://example.com/style.json");
  },
  deactivate() {
    // Clean up controls, listeners, and plugin state here.
  },
};
```

Map control plugins can optionally expose `getMapControlPosition()` and `setMapControlPosition()` so the desktop Plugins menu can move the control between map corners. Position-aware plugins should remove and recreate or re-add their control when the position changes.

Plugins with serializable runtime settings can expose `getProjectState()` and `applyProjectState()` so GeoLibre can save and restore those settings in the project file. A wrapper should use these hooks to adapt upstream control APIs such as `getState()` without requiring every upstream package to implement a GeoLibre-specific interface.

`applyProjectState()` is also called when only the map style was reloaded, such as after a basemap change. An active plugin then gets back what its own `getProjectState()` returns, not what the project last stored, so it can redraw the sources and layers the new style dropped. It is not called when `getProjectState()` returns `undefined`. Applying the state a plugin already has should therefore be safe to repeat.

Plugins that render with deck.gl should call `app.getDeckGL()` (returns a promise) to obtain GeoLibre's own deck.gl modules — `core`, `layers`, `aggregationLayers`, `geoLayers`, `meshLayers`, and `mapbox` (a `mapbox.MapboxOverlay` you create yourself must use `interleaved: false`; for interleaved rendering use `app.setDeckLayers`, below). Render on the host's single deck.gl instance rather than bundling a second copy: deck.gl and luma.gl throw on a version mismatch and share global singletons, so a bundled copy fails to render. Call it with optional chaining (`app.getDeckGL?.()`) since a host variant may not ship deck.gl.

To draw deck.gl layers in the map's depth buffer alongside Google 3D Tiles, COG rasters and GeoLibre's own Deck.gl layers, hand them to the host's shared interleaved overlay with `app.setDeckLayers(layers)`:

```ts
const deck = await app.getDeckGL?.();
if (deck) {
  app.setDeckLayers?.([
    new deck.layers.ArcLayer({ id: "my-arcs", data, getSourcePosition, getTargetPosition }),
  ]);
}
// Animate by calling it again with updated layers; clear with app.setDeckLayers?.([]).
```

Each call replaces the plugin's previous list. Layers draw after the built-in producers, in the order given, are scoped to the calling plugin (one plugin cannot change another's), and are removed when the plugin deactivates. Do not create an interleaved `MapboxOverlay` of your own: deck.gl keeps one interleaved Deck per map, so a second overlay makes every other plugin's interleaved layers disappear (see #1149). Layer ids must be unique across the whole overlay (deck.gl matches layers by id alone), so prefix them with your plugin id; a layer whose id is already drawn by another plugin, by a built-in producer, or earlier in your own list is skipped with a warning. Where the renderer has no interleaved overlay (the ArcGIS 3D global view) the layers are kept but nothing is drawn.

### Recording the map

`app.startMapRecording(options)` records the live map to a video, with the same recorder as **Controls → Record video…**. It captures the map canvas, including layers drawn with `app.setDeckLayers`, but not HTML panels:

```ts
const recording = await app.startMapRecording?.({ title: "Morning peak", maxSeconds: 20 });
if (recording) {
  playMyAnimation(); // capture has begun
  const { blob, extension } = await recording.finished; // or: await recording.stop()
  await uploadSomewhere(blob, `peak.${extension}`);
}
```

- **Options.** `fps` is 10 to 60 (default 30). `title` and `caption` are burned into the video. The recording stops by itself after `maxSeconds`: 60 by default, 1 to 120, because the video is held in memory (about 90 MB a minute).
- **Ending.** A recording can end before the plugin calls `stop()`: after `maxSeconds`, when the user presses **Stop**, when the plugin deactivates, or when the map renderer changes. `finished` settles in every case: it resolves with the same `{ blob, mimeType, extension }` as `stop()` (which can still be called afterwards) when recording ends by any of those means, and both reject when recording fails partway, for example in the video encoder. The `blob` is empty when the recording ended before its first frame. The browser draws no frames in a hidden tab, so the picture stands still there while `maxSeconds` keeps running.
- **Saving.** GeoLibre does not save the video; the plugin decides what to do with the `Blob`.
- **Indicator.** While a plugin records, GeoLibre shows the plugin's name, the elapsed time, and a **Stop** button. The API has no option to hide it.
- **One at a time.** The promise rejects while another recording runs, whether from a plugin or from the Record video dialog. It also rejects when the browser cannot record the map, when the recording is stopped before capture begins, and for a plugin that is not active.

Sandboxed plugins do not have this method.

### Shared projection library

External plugins can use `app.getProj4()` to resolve the host's proj4 module
namespace. Its `default` export is the callable library:

```typescript
import type * as Proj4 from "proj4";

const module: typeof Proj4 | undefined = await app.getProj4?.();
if (!module) throw new Error("This plugin requires a host with getProj4 support.");
const proj4 = module.default;
proj4.defs("my-plugin:utm32n", "+proj=utm +zone=32 +datum=WGS84 +units=m +no_defs");
const [longitude, latitude] = proj4("my-plugin:utm32n", "EPSG:4326", [500000, 0]);
```

This returns longitude 9 and latitude 0. See the
[proj4 API](https://github.com/proj4js/proj4js/blob/master/README.md) for coordinate
conversion and CRS definitions. The mutable definitions registry is shared with
the host (including ArcGIS/Zarr reprojection) and all plugins. Register only
plugin-prefixed names, as above; do not register or redefine `EPSG:*` names or
names belonging to the host or other plugins. A conflicting definition can
silently corrupt subsequently created transforms. These naming rules are a
plugin-author responsibility, not an isolation boundary enforced by this API.
Unknown EPSG definitions are not fetched automatically.

For one-off conversions, pass the definition directly instead of modifying the
shared registry:

```typescript
const [longitude, latitude] = proj4(
  "+proj=utm +zone=32 +datum=WGS84 +units=m +no_defs",
  "EPSG:4326",
  [500000, 0],
);
```

Older or variant hosts may omit `getProj4`; plugins must handle that absence.
Shared access does not change `addGeoJsonLayer`'s WGS84 longitude/latitude
requirement: reproject source coordinates before adding the layer. Omit proj4's
runtime import and dependency from the plugin bundle when using this API;
type-only references, such as the namespace import above, need no runtime copy.

Plugins can also declare URL query parameters and handle them when GeoLibre opens. URL parameter handlers run after the map is ready, external plugins are loaded, and project plugin state has been restored. GeoLibre calls handlers for plugins whose declared parameter names are present in the URL, and it suppresses repeated handling of the same URL context for the same plugin. If a matching plugin is registered (installed) but inactive, GeoLibre first attempts to activate it via `PluginManager.activate`; the handler runs only if activation succeeds (an `activate()` that returns `false` or throws leaves the plugin inactive and skips dispatch). Parameter names are case-sensitive, as URL query parameters are: declaring `exampleGeoJson` will not match `?ExampleGeoJson=…`.

```typescript
import type { GeoLibreAppAPI, GeoLibrePlugin } from "@geolibre/plugins";

export const plugin: GeoLibrePlugin = {
  id: "example-url-loader",
  name: "Example URL Loader",
  version: "0.1.0",
  urlParameterNames: ["exampleGeoJson"],
  activate() {
    // Set up controls or plugin state here.
  },
  deactivate() {
    // Clean up controls, listeners, and plugin state here.
  },
  async handleUrlParameters(app: GeoLibreAppAPI, params: URLSearchParams) {
    for (const dataUrl of params.getAll("exampleGeoJson")) {
      // URL parameter values are attacker-controlled: only fetch HTTPS URLs
      // and verify the origin is one you trust before loading. Parsing the
      // value rejects malformed URLs, and the protocol check blocks
      // non-HTTPS schemes (file://, data:, http://); neither protects
      // against SSRF to loopback or private-network addresses.
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(dataUrl);
      } catch {
        continue;
      }
      if (parsedUrl.protocol !== "https:") continue;
      const response = await fetch(parsedUrl.href);
      if (!response.ok) continue;
      app.addGeoJsonLayer("Example URL layer", await response.json(), dataUrl);
    }
  },
};
```

Validate URL parameter values before acting on them. Anyone can craft a link to GeoLibre, so handlers that fetch a parameter value should reject unexpected schemes (`file://`, `data:`, plain `http://`) and only contact origins they trust.

For example:

```text
https://web.geolibre.app/?url=https://example.com/project.geolibre.json&exampleGeoJson=https://example.com/data.geojson
```

A URL parameter activates only an already-registered (installed) plugin that owns it; it never loads a plugin from the URL. For external plugins, include the plugin manifest URL in the project `plugins` state (so the plugin is registered) before relying on its URL handler — the matching parameter then activates and dispatches it even if it is not in the active set.

## Read-only layer and feature queries

External plugins can inspect the current layer list, a layer's GeoJSON features,
the current feature selection, and features in GeoEditor's Sketches layers. The
methods are optional so the same plugin remains compatible with older hosts.

```typescript
const layers = app.listLayers?.() ?? [];
const selectedLayerId = app.getSelectedLayerId?.() ?? null;
const selectedFeatures = app.getSelectedFeatures?.() ?? [];

if (selectedLayerId && app.getLayerFeatures) {
  const layerFeatures = app.getLayerFeatures(selectedLayerId);
  console.log(layers, layerFeatures, selectedFeatures);
}

const drawnFeatures = app.getDrawnFeatures?.() ?? [];
```

`getSelectedFeatures` returns every selected feature in the selected layer, not
only the most recently selected feature. Features without a GeoJSON `id` are
matched using their zero-based array index converted to a string. An empty
selection returns an empty array. `getLayerFeatures` throws when the layer id is
unknown and returns an empty array for a layer that has no GeoJSON features.

Selection subscriptions fire after the selected layer or selected feature-id
array changes. Keep and call the returned unsubscribe function during plugin
deactivation:

```typescript
const unsubscribe = app.onSelectionChange?.(({ layerId, features }) => {
  console.log(layerId, features);
});

// In deactivate or another cleanup path:
unsubscribe?.();
```

These methods are a read-only query surface: calling them does not change the
GeoLibre store. Plugins must also treat returned GeoJSON features as read-only
and use host APIs such as `addGeoJsonLayer` when they need to add data.

## Active map click tool

Plugins that handle map clicks or hover can avoid presenting their own
interaction while a GeoLibre map tool owns the pointer. The optional live
getter and subscription cover Identify, feature selection and the GeoEditor
across map renderers; they do not depend on the cursor style or saved project
snapshot.

```typescript
const currentTool = app.getActiveMapTool?.() ?? null;
if (currentTool !== null) closePluginPopup();
const unsubscribe = app.onActiveMapToolChange?.((tool) => {
  if (tool !== null) closePluginPopup();
});

function handleMapClick(event: unknown) {
  if ((app.getActiveMapTool?.() ?? null) !== null) return;
  openPluginPopup(event);
}

function handleMapHover(event: unknown) {
  if ((app.getActiveMapTool?.() ?? null) !== null) return;
  showPluginTooltip(event);
}

// In deactivate or another cleanup path:
unsubscribe?.();
```

`getActiveMapTool` returns `"identify"` while Identify is enabled,
`"feature-selection"` while a selection gesture owns map clicks, `"geo-editor"`
while the GeoEditor plugin is on (its toolbar is on the map, so any click may
draw, place a vertex or pick a feature to edit, including while a layer is in
"Edit geometry"), and `null` otherwise. When states overlap, feature selection
takes precedence over Identify, and both take precedence over the GeoEditor.
Changing the Identify target does not emit a tool change. Subscribers receive
only changes after registration, not an initial callback; read the getter to
initialize plugin state. Keep and call the returned unsubscribe function on
deactivation.
Replacing one active selection gesture with another keeps
`"feature-selection"` active without an intermediate `null`.

Both methods are optional so plugins remain compatible with older hosts.

## GeoEditor sessions

A plugin whose layer users edit in the GeoEditor can follow those sessions, for example to offer to sync the changes to a server when the user finishes, and can open one for the user.

```typescript
const unsubscribe = app.onEditSessionChange?.((change) => {
  // `saved` is only on an "ended" change.
  if (change.layerId === myLayerId && change.state === "ended" && change.saved) {
    offerToSync(app.getLayerFeatures?.(myLayerId) ?? []);
  }
});

// From a "Draw the location" button in the plugin's panel:
if (!(await app.startEditSession?.(myLayerId))) {
  showMessage("This layer can't be edited here.");
}
```

- **`getEditSessionLayerId`** returns the layer open in the GeoEditor, or `null`.
- **`onEditSessionChange`** reports `{ layerId, state: "started" }`, and `{ layerId, state: "ended", saved }` when the session ends. `saved` is only on an `"ended"` change, and is `false` when the user cancelled, or the layer was removed mid-session. A callback that throws is logged, and still gets the next change (such as the new session's start on a switch). Switching to another layer reports the old session's end, then the new one's start. It doesn't call back immediately; read `getEditSessionLayerId` for the current state.
- **`startEditSession`** opens a session the way a layer's **Edit geometry** action does, activating the GeoEditor if it's off and saving an open session on another layer first. It resolves `false` on a renderer the editor doesn't support, for a layer that isn't an editable vector layer, or if the GeoEditor can't be activated. Overlapping calls run one after another. Starting saves and ends any open session first, so after overlapping calls the open session is the last call's, but only if that call resolved `true`. A call still waiting for earlier ones after a minute gives up and resolves `false`.

All three are optional, so call them with optional chaining for older hosts.


## Updating and removing layers

A plugin that shows data held elsewhere, such as records in a remote service, can keep its layer current without removing and re-adding it. `updateGeoJsonLayer` replaces a GeoJSON layer's features, as saving a GeoEditor session or refreshing a layer does: the layer keeps its id, name, place in the layer order, group, style and visibility. `removeLayer` removes a layer the way the Layers panel does.

```typescript
const layerId = app.addGeoJsonLayer("Survey records", await fetchRecords());

async function refresh() {
  // false when the layer is gone, isn't GeoJSON, or is being edited.
  if (!app.updateGeoJsonLayer?.(layerId, await fetchRecords())) {
    // Retry after the edit session ends, or tell the user.
  }
}

function deactivate() {
  app.removeLayer?.(layerId);
}
```

- **Edit sessions win.** While the layer is open in the GeoEditor, `updateGeoJsonLayer` returns `false` and changes nothing, so the user's unsaved edits aren't overwritten.
- **Removal is complete.** `removeLayer` clears the selection, legend and other references to the layer, and ends a GeoEditor session on it without saving. Unknown ids are ignored.
- Both are optional, so call them with optional chaining for older hosts.

## Layer groups

A plugin that adds several related layers can put them in a Layers-panel group (a folder) instead of leaving them loose at the panel root, and can nest one group inside another the same way a user can by hand.

```typescript
// Create a folder, optionally moving existing layers into it. Returns its id.
const basins = app.addLayerGroup?.("Basins", [catchmentLayerId]) ?? null;

// Append to a folder you created earlier rather than creating a second one
// with the same name. A null group id lifts the layers back to the root.
// Pass `beforeLayerId` (an id from `getLayers()`, bottom-first) to place the
// moved layers beneath that layer; when anchoring to another group, pass its
// bottom-most member so group contiguity preserves the placement.
app.moveLayersToGroup?.([outletLayerId], basins);

// Nest a folder inside another one. A null parent lifts it back to the root.
const subBasins = app.addLayerGroup?.("Sub-basins");
if (basins && subBasins) app.moveLayerGroupToGroup?.(subBasins, basins);

// Remove the folder without removing the layers inside it.
if (subBasins) app.removeLayerGroup?.(subBasins);
```

`moveLayerGroupToGroup` is the group-of-groups counterpart of `moveLayersToGroup`: the same reparenting the Layers panel's own "Move to group" menu performs. It is a no-op when either id is unknown, when the group is already in that parent, and when the move would make a group its own ancestor — the host refuses the cycle rather than corrupting the tree, so a plugin does not have to walk the parent chain itself.

A call to `addLayerGroup` that names its layers reuses a folder of the same name that holds nothing but some of those layers (or nothing at all) instead of creating a second one. That is what happens when a saved project is reopened: the folder comes back with the plugin's layers in it, and the plugin, reactivated, asks for it again. A namesake that holds anything else, another layer or a subgroup, is a different folder and is left alone, and a call without layers always creates a new group. An empty folder of that name, even one the user made, is reused.

`addLayerGroup` is the only source of group ids for folders a plugin creates. To address a folder it did not create — one the user made, or one another plugin made — read the tree first:

```typescript
const groups = app.listLayerGroups?.() ?? [];
const existing = groups.find((group) => group.name === "Basins");
const roots = groups.filter((group) => group.parentId === null);
```

`listLayerGroups` returns every group with `parentId` set to the enclosing group's id, or `null` at the root, so the flat array describes the whole folder tree. It is the store's own group order, which is not the panel's: the panel re-orders a group after its parent for display, while a reparent leaves the array alone. Like the other read-only queries, calling it does not change the store.

Group visibility and opacity are **combined** with each child layer's own: a hidden group hides its children on the map without touching their individual `visible` flags, and group opacity multiplies into each child's. `removeLayerGroup` through this API removes only the folder, never its contents: the layers it held move to the panel root, and any groups nested inside it are reparented to the removed folder's own parent.

These methods are typed optional for forward-compatibility with host variants, so call them with optional chaining.

## Layer visibility

`setLayerVisibility` shows or hides a layer the way the Layers panel's eye button does. It updates the layer store, so the eye icon, the map and a saved project all agree; hiding the MapLibre layer directly would leave the panel showing it as visible until the next sync turned it back on. It accepts any layer id, not only the plugin's own, throws for an unknown one, and throws a `TypeError` when `visible` is not a boolean. Read the current state with `listLayers`.

```typescript
// After turning a raster into outlines, show only the outlines.
app.setLayerVisibility?.(rasterLayerId, false);
```

## Layer styles

`importLayerStyle` applies a style written in another format to a layer, like the Layers panel's "Import style": an OGC SLD, a QGIS QML, an ArcGIS Pro layer file (`.lyrx`) or a Mapbox GL style JSON, detected from the content. The style is merged over the layer's current one, so fields it does not describe keep their values, and it is saved with the project. A `.lyrx` symbol is the exception: it is a whole symbol, so it also switches off the layer's dash, blur, line decorations, fill pattern, inverted fill, icon marker, heat map or cluster renderer and proportional sizing, and resets outline transparency, widths and circle radius to GeoLibre's defaults where the file does not set them. Like the Layers panel, it styles only GeoJSON and vector-tile layers; it accepts any such layer id, not only the plugin's own, and throws for an unknown one.

A plugin that adds features from a web service can dress them as the service does. A GeoServer, for example, returns a layer's SLD for WMS `GetStyles`:

```typescript
const layerId = app.addGeoJsonLayer("Land cover", features);
const sld = await(
  await fetch(
    `${wmsUrl}?service=WMS&version=1.1.1&request=GetStyles&layers=M5:L4`
  )
).text();
const result = app.importLayerStyle?.(layerId, sld);
if (result && !result.ok)
  console.warn(`Style not applied (${result.reason})`, result.warnings);
```

`result.warnings` lists what the style asked for that GeoLibre could not represent. On failure, `reason` is `invalid` when the text is not a style in any format read, `no-match` when it parsed but describes no symbology the layer can wear, `unsupported-layer` when the layer is not a vector layer; the layer is left untouched.

### Custom MapLibre tile protocols

Call `app.registerMapProtocol?.(scheme, load)` when a plugin needs to serve tile
URLs from its own data. It registers on GeoLibre's MapLibre instance, so a
packaged plugin can use URLs such as `my-plugin-tiles://tiles/{z}/{x}/{y}` without
bundling another copy of MapLibre. Use a plugin-specific lowercase scheme.
GeoLibre rejects browser URL schemes, its own schemes (`pmtiles`, `cog`,
anything starting with `geolibre-`, and those of its built-in plugins) and
schemes that are already registered.

The loader receives MapLibre's request and abort controller and returns a
promise resolving to `{ data: ArrayBuffer }` for binary tiles. Tie any fetching
or worker request to the abort signal. Call the returned disposer when replacing
the tile source or dropping the protocol. GeoLibre also disposes registrations
on plugin deactivation or failed activation. Callers supporting older GeoLibre
releases should feature-detect the method.

The registry is shared by every renderer. MapLibre loads the scheme directly,
and the Cesium globe and the ArcGIS renderer read raster tile layers through the
same loader. Mapbox has no custom protocols, so a scheme registered there loads
nothing (see [Supporting the Mapbox renderer](#supporting-the-mapbox-renderer)).

## Raster and tile layers

`addGeoJsonLayer` registers vector data as a native layer. For raster and tile data there are three matching helpers — `addTileLayer` (XYZ), `addWmtsLayer` (WMTS), and `addWmsLayer` (WMS). Each returns the new layer's id, and the layer appears in the Layers panel with full opacity, reorder, and styling support and persists with the project, so a plugin no longer has to call `getMap().addSource()/addLayer()` directly (which leaves the layer invisible to GeoLibre's layer store).

```typescript
export interface GeoLibreTileLayerOptions {
  tileSize?: number; // default 256
  attribution?: string;
  bounds?: [number, number, number, number]; // [west, south, east, north] in WGS84
  minzoom?: number;
  maxzoom?: number;
  scheme?: "xyz" | "tms"; // default "xyz". "tms" flips {y}; {-y} is a separate flip, and the two cancel
  visible?: boolean; // default true
  opacity?: number; // default 1
  beforeLayerId?: string; // insert beneath this layer
  metadata?: Record<string, unknown>; // provenance merged into layer.metadata
}

export interface GeoLibreWmsLayerOptions extends GeoLibreTileLayerOptions {
  url: string; // WMS GetMap endpoint
  layers: string; // comma-separated layer name(s)
  styles?: string;
  format?: string; // default "image/png"
  transparent?: boolean; // default true
  version?: string; // "1.1.1" (default) or "1.3.0" (sends CRS instead of SRS)
  crs?: string; // "EPSG:3857" (default), "EPSG:4326", "CRS:84" (1.3.0 only), any "EPSG:<code>"
  queryable?: boolean; // false when the capabilities mark the layers queryable="0": identify skips it
}

export interface GeoLibreWfsLayerOptions {
  url: string; // WFS GetFeature endpoint
  typeName: string; // advertised feature type
  version?: string; // defaults to "2.0.0"
  bbox?: [number, number, number, number]; // [west, south, east, north] in WGS84
  maxFeatures?: number; // positive integer, default 1000; sent as count (WFS 2.x) or maxFeatures
  metadata?: Record<string, unknown>; // provenance merged into layer.metadata
}

export interface GeoLibreCogLayerOptions {
  engine?: "maplibre-gl-raster" | "cog-tiler-wasm" | "titiler" | "auto"; // see below
  bands?: string; // "1" (single band) or "1,2,3" (RGB)
  colormap?: string; // named colormap for a single-band COG, e.g. "terrain"
  rescaleMin?: number;
  rescaleMax?: number;
  nodata?: number; // pixel value rendered transparent
  opacity?: number; // default 1
  beforeLayerId?: string;
  zoomTo?: boolean; // fit the map to the COG once loaded (default true)
}
```

```typescript
// XYZ tiles (e.g. an imagery, topo, or DEM hillshade endpoint).
app.addTileLayer?.(
  "LINZ Aerial Imagery",
  "https://tiles.example.nz/aerial/{z}/{x}/{y}.png",
  {
    attribution: "Sourced from LINZ. CC BY 4.0",
    maxzoom: 22,
    bounds: [166.0, -47.5, 178.6, -34.0],
  }
);

// WMTS tile URL template.
app.addWmtsLayer?.(
  "LINZ Topo50",
  "https://tiles.example.nz/topo50/{z}/{x}/{y}.png"
);

// WMS — pass the request parameters; the host builds the GetMap tile URL.
app.addWmsLayer?.("LINZ Coverage", {
  url: "https://wms.example.nz/wms",
  layers: "coverage",
  transparent: true,
});

// A WMS that does not offer EPSG:3857: request a CRS it lists instead.
app.addWmsLayer?.("Cadastral parcels", {
  url: "https://wms.example.it/wms",
  layers: "parcels",
  version: "1.3.0",
  crs: "EPSG:6706",
});

// The capabilities mark the layer queryable="0": identify skips it.
app.addWmsLayer?.("Buildings", {
  url: "https://wms.example.it/wms",
  layers: "buildings",
  queryable: false,
});

// A layer found in a catalogue: keep its provenance with it.
app.addWmsLayer?.("Bathymetry", {
  url: "https://wms.example.org/wms",
  layers: "bathymetry",
  metadata: {
    catalogRecordId: "rndt:abc-123",
    catalogRecordUrl: "https://catalog.example.org/records/abc-123",
    publisher: "Example Hydrographic Office",
    license: "CC BY 4.0",
  },
});

// COG — read the GeoTIFF directly (client-side), with raster controls.
const cogId = await app.addCogLayer?.(
  "LINZ DEM",
  "https://cog.example.nz/dem.tif",
  { colormap: "terrain", nodata: -9999 }
);
```

`addTileLayer`, `addWmtsLayer`, `addWmsLayer`, and `addWfsLayer` take an optional `metadata` object, merged into the new layer's `metadata`. Use it to leave a catalogue layer's provenance with it (the record id, a link to its metadata page, the publisher, the licence): it is shown in the layer's Metadata dialog and saved with the project. It must be a plain, JSON-serializable object, or the call throws (`addWfsLayer` rejects). GeoLibre's own keys win over a field of the same name, and credential-named fields (`token`, `apiKey`, ...) are stripped when the project is shared or exported. The Metadata dialog also shows the service address and request fields GeoLibre keeps on a service or tile layer's `source` (for WMS: `url`, `layers`, `styles`, `format`, `version`, `crs`, and `queryable` when false), with credentials removed.

WFS layers use the host's GetFeature loader, including GeoJSON/GML fallback, reprojection, desktop native HTTP, and refresh. `addWfsLayer` resolves with the new layer id and rejects if loading fails or the service returns no features. Saved projects normally keep the request URL rather than embedding the downloaded collection, and reopening fetches it again. Exception: if saving strips credentials from the URL, the fetched collection is embedded so the layer remains visible without storing the secret; it is not refetched from the sanitized URL. The optional bbox is WGS84 `[west, south, east, north]` and must not cross the antimeridian (`west` must not exceed `east` — a Pacific-spanning box throws); `maxFeatures` (default 1,000) caps the request and is stored in the GetFeature URL, so refreshes and projects that retain the URL use the same limit.

`addWfsLayer` requires an absolute HTTP(S) URL and sends its request through the same host-managed WFS path Add Data uses: the desktop app fetches through the native HTTP client (bypassing CORS) and the web build through its development proxy. Credentials in the URL are never written to diagnostics or a saved project: the native diagnostics log records userinfo and credential query values (including AWS `x-amz-*` parameters) as `[redacted]`, and a save strips the URL's userinfo and credential parameters while keeping the fetched collection embedded so it stays visible without persisting the secret.

The example uses a hostname, which the desktop app and the Vite development server accept. Any destination your plugin chooses is fetched from the user's own browser or desktop network position, so treat the URL as untrusted input and do not embed credentials you would not want a shared project or diagnostics log to reveal.

```typescript
const layerId = await app.addWfsLayer?.("Roads", {
  url: "https://services.example.org/geoserver/wfs",
  typeName: "transport:roads",
  bbox: [10, 40, 12, 42],
  maxFeatures: 5000,
});
```

`options.engine` picks the renderer (`"maplibre-gl-raster"` for the GPU/deck.gl path, `"cog-tiler-wasm"` for the WebAssembly tiler, `"titiler"` for a TiTiler server). Unlike the other options it is **not per layer**: the raster control holds one engine for every raster it manages, so naming one re-renders the rasters already on the map. Pass `"auto"` to leave whatever the control is on alone; omit it and the GPU renderer is used. The GPU renderer requires a Mercator projection, so a plugin that expects to work on the globe should ask for `"cog-tiler-wasm"`.

`addWmsLayer` requests Web Mercator tiles unless `crs` names another CRS, for a server whose capabilities do not list EPSG:3857. Pick one the layer lists, preferably geographic (`EPSG:4326`, `EPSG:4258`, `EPSG:6706`, or `CRS:84` with `version: "1.3.0"`), otherwise a projected `EPSG:<code>` such as `EPSG:25832`. Only the desktop app redraws those tiles into Web Mercator: the web build still sends the Web Mercator BBOX, so such a layer stays blank there. The exception is a map drawn in that CRS (`app.getMapCrs()?.code`, see [Reading the map CRS](#reading-the-map-crs)): the host then asks every WMS layer for its tiles in the map's CRS, so a layer the server lists in it lines up on both builds. An unsupported value, or `CRS:84` with WMS 1.1.1, throws.

`scheme` defaults to `"xyz"`. `"tms"` flips the `{y}` row. A `{-y}` placeholder is a second flip and does not select TMS, on a bare template or in TileJSON. A document that sets `"scheme": "tms"` and also writes `{-y}` requests the ordinary XYZ row, because the two flips cancel. The stored template and scheme stay as written. One template, and every URL in one TileJSON `tiles` list, uses `{y}` or `{-y}`, not both.

`addTileLayer`/`addWmtsLayer`/`addWmsLayer` expect **pre-rendered tiles** (e.g. a COG already served through a tiler such as titiler as an XYZ endpoint). `addCogLayer` is different: it loads the **GeoTIFF itself** and renders it client-side, exposing band selection, rescale, colormap, and nodata in the raster panel. It is async (it fetches the file's header), so it returns a `Promise<string>` and rejects if the COG cannot be read.

The helpers are typed optional for forward-compatibility with host variants, so call them with optional chaining (`app.addTileLayer?.(...)`).

> **Desktop (Tauri) note:** The desktop app enforces a Content Security Policy. Its `connect-src` allows any `https:` or `http:` host, so tile and data requests from a plugin reach their server, but `script-src` only allows the app itself, `blob:` URLs and a short list of version-pinned CDN paths. A plugin that injects a `<script>` or `import()`s a module from another host is blocked; bundle that code into the plugin instead. A bundled (first-party) plugin can add the path to `script-src` in `apps/geolibre-desktop/src-tauri/tauri.conf.json` (see [Desktop CSP `script-src` allowlist](maintenance.md#desktop-csp-script-src-allowlist)). The web build is unaffected.

### Vector tile layers

`addVectorTileLayer` adds a vector tile (MVT) layer from a tile URL template (`{z}`/`{x}`/`{y}`) or a TileJSON URL and returns its id. The layer is the same as one added from **Add Data → OGC Vector Tiles**: it appears in the Layers panel, takes the Style panel's controls, and persists with the project. Vector tiles carry no styling, so name the tileset's source layers to draw; GeoLibre reads the geometry type and attribute names from the tiles it loads.

```typescript
export interface GeoLibreVectorTileLayerOptions {
  sourceLayers: string[]; // at least one
  bounds?: [number, number, number, number]; // [west, south, east, north] in WGS84
  minzoom?: number; // 0-24
  maxzoom?: number; // 0-24; overzoomed beyond it
  visible?: boolean; // default true
  opacity?: number; // default 1
  beforeLayerId?: string; // insert beneath this layer
  metadata?: Record<string, unknown>; // provenance merged into layer.metadata
  headers?: Record<string, string>; // sent with tile requests; see below
}

const layerId = app.addVectorTileLayer?.("Sites", "https://tiles.example.org/sites/{z}/{x}/{y}.pbf", {
  sourceLayers: ["sites"],
  maxzoom: 14,
});
```

The URL must be absolute HTTP(S), and a template needs all three of `{z}`, `{x}` and `{y}`, written in lowercase (a URL with none is read as TileJSON). Other placeholders such as `{s}` or `{-y}` aren't recognized; for a TMS tileset, serve or rewrite an XYZ template. It throws when that isn't so, `name` is blank or not a string, `sourceLayers` is missing, empty or holds a blank name, `bounds` is not four numbers, the zoom range is out of bounds or inverted, or `opacity` is outside 0–1. The layer's `metadata.sourceKind` is `"plugin-vector-tiles"`; metadata keys GeoLibre uses to decide how a layer is drawn (`sourceKind`, `customLayerType`, `nativeLayerIds`, `sourceIds`, `sourceId`, `externalNativeLayer`, `externalDeckLayer`, `controlOwnsPaint`, `nativeFillExtrusion`) are dropped from `options.metadata`. With a TileJSON URL, MapLibre reads the zoom range from the TileJSON, so `minzoom` and `maxzoom` throw there; `bounds` is still kept as the extent **Zoom to layer** uses. `bounds` must lie within ±180° and ±90° with `west` ≤ `east` and `south` ≤ `north` (an extent can't cross the antimeridian). Tiles are drawn on MapLibre, Mapbox and the ArcGIS renderer, and draped on the Cesium globe, like other vector tile layers.

### PMTiles layers

`addPMTilesLayer` adds a layer that draws a remote [PMTiles](https://docs.protomaps.com/pmtiles/) archive, vector or raster, read with HTTP range requests. It resolves with the layer's id once it has read the archive's header and metadata. The layer is the kind **Add Data → PMTiles** adds: it appears in the Layers panel, takes the Style panel's controls, and persists with the project, and it is drawn on MapLibre, the Cesium globe and the ArcGIS renderer. GeoLibre reads the tile type, zoom range and extent from the archive, so a plugin passes only the URL. Add Data splits a vector archive into one layer per source layer; `addPMTilesLayer` adds one layer that draws every source layer it names, so the plugin has one id to style, hide or remove.

```typescript
export interface GeoLibrePMTilesLayerOptions {
  sourceLayers?: string[]; // vector only; default: every layer in the archive's metadata
  visible?: boolean; // default true
  opacity?: number; // default 1
  style?: Partial<LayerStyle>; // merged over the default style
  beforeLayerId?: string; // insert beneath this layer
  metadata?: Record<string, unknown>; // provenance merged into layer.metadata
  headers?: Record<string, string>; // sent with the archive's range requests; see below
  attribution?: string; // shown in the map's attribution control
}

const layerId = await app.addPMTilesLayer?.(
  "Project boundary",
  "https://tiles.example.org/boundaries/site-42.pmtiles",
  {
    sourceLayers: ["boundary"],
    style: { fillColor: "#0f766e", fillOpacity: 0.2 },
    attribution: "Example Conservation Agency",
  },
);
if (layerId) app.fitLayer?.(layerId);
```

A relative URL, such as `tiles/site-42.pmtiles` for an archive on the app's own host, resolves against the page. The resolved URL must use HTTP(S), and GeoLibre accepts and strips a leading `pmtiles://` prefix. Use an absolute URL for remote archives in the desktop app. The project saves the absolute URL, including its query string. GeoLibre rejects URLs containing a username or password. Keep tokens and signatures out of the URL. Use HTTPS and pass HTTP credentials in `options.headers`, which GeoLibre holds in memory for the session. GeoLibre rejects nonempty `options.headers` for archives it signs for S3.

For vector archives, `sourceLayers` defaults to all `vector_layers` in the archive metadata. Explicit names must match those metadata entries exactly, including spaces. If the metadata lists no source layers, supply the names explicitly. Omitting them in that case rejects the call. Omit `sourceLayers` for raster archives. If two names generate the same style-layer ID, such as `a/b` and `a_2Fb`, add them in separate calls.

GeoLibre merges `style` over its defaults after discarding unknown fields and incorrectly typed values. Out-of-range fill opacity and negative circle radii use the defaults. The outline takes `fillColor` unless `strokeColor` is set. Use this option to style the layer as it is added. `importLayerStyle` supports other layer formats.

The call also rejects a blank or non-string `name`, an unreadable archive, invalid options, or a project switch while it reads the archive. The layer's `metadata.sourceKind` is `"pmtiles-url"`. GeoLibre removes the same render-routing keys as `addVectorTileLayer`, plus `controlArchiveId`, from `options.metadata`. The ArcGIS renderer supports MVT vector archives. An MLT archive can be added to the project for use in a renderer that supports it.

### Layer capabilities, popups, and the Layer Library

Plugins can finish configuring any layer they add with `setLayerCapabilities` and `setLayerPopup`, and can list or add entries from the deployment and user Layer Libraries with `listLayerLibrary` and `addLayerFromLibrary`:

```typescript
// Limit UI actions offered for a licensed layer (saved with the project).
// Each call replaces the flags set before, so pass every flag you want to keep;
// an unset flag goes back to the source's default. Only boolean flags are accepted
// (never a server saved-view reference). Capabilities limit what the UI offers;
// they are not access control.
app.setLayerCapabilities?.(layerId, { export: false });

// Configure (or pass null to clear) the layer's Identify popup.
app.setLayerPopup?.(layerId, {
  titleField: "name",
  fields: [{ field: "designation", label: "Designation" }],
});

// List deployment entries first, then user ("My Data") entries, and add one.
const items = (await app.listLayerLibrary?.()) ?? [];
const entry = items.find((item) => item.origin === "deployment");
if (entry) {
  const addedId = await app.addLayerFromLibrary?.(entry.id, {
    beforeLayerId: layerId,
    headers: { Authorization: `Bearer ${accessToken}` },
  });
}
```

- `setLayerCapabilities` and `setLayerPopup` both return `false` when no layer matches `layerId`, and throw on invalid argument types.
- `listLayerLibrary` resolves once the deployment policy's Layer Library bundle (if configured) has finished loading or failed, returning deep copies so mutating an item does not alter store state.
- `addLayerFromLibrary` runs the same add and plugin-restore path as the Browser panel, returning the new layer's live ID. It rejects on an unknown `entryId`, invalid headers, `headers` on an entry with no tile, archive or Zarr URL to send them to or one that isn't `https://` (tiles and archives may also use `http://` on a loopback host), or an entry whose features live only in a local file. As in the Browser panel, a layer whose data can't be read is still added: it stays in the Layers panel without drawing, and the console says why.

### Authenticated tile requests

A tile service that needs the signed-in user (an `Authorization` header, an API key header) can't take credentials in the tile URL without leaking them into the saved project. Pass `headers` to `addVectorTileLayer` or `addPMTilesLayer`, or call `setLayerRequestHeaders` for any tile layer (from `addVectorTileLayer`, `addPMTilesLayer`, `addTileLayer`, `addWmtsLayer` or Add Data), and GeoLibre adds them to the requests whose URL starts with the layer's tile template up to its first `{`, or with its TileJSON URL. MapLibre, Cesium and ArcGIS send the headers with PMTiles range requests through GeoLibre's shared reader. Archives that GeoLibre signs for S3 use their signed URLs. When layers share an archive URL, the most recently set layer headers apply to its shared range requests.

```typescript
const layerId = app.addVectorTileLayer?.("Sites", tilesUrl, {
  sourceLayers: ["sites"],
  headers: { Authorization: `Bearer ${accessToken}` },
});

// After a token refresh: the next tile request carries the new token.
app.setLayerRequestHeaders?.(layerId, { Authorization: `Bearer ${newAccessToken}` });
```

- **Session only, and tied to the layer.** Headers are held in memory, never written to the layer, a saved project or a share. They're dropped when the layer is removed, whichever way (the Layers panel, undo, `removeLayer`), when its tile URL changes to another host or path (a token in the query string after the placeholders can change), and when another project opens. A layer that comes back (redo, or a reopened project) needs them set again; `setLayerRequestHeaders(layerId, null)` stops sending them, for example when the plugin deactivates.
- **Scoped to one host.** The tile template must have a fixed host and the start of a path before its first `{`: `https://tiles.example.org/{z}/{x}/{y}.pbf` works, but `https://{s}.tiles.example.org/...` or `https://{z}.example.org/...` doesn't, since its match would be `https://` and the headers would reach every server. Those throw rather than register.
- **One transform for everyone.** GeoLibre builds its MapLibre maps with a single `transformRequest` that adds the registered headers, and GeoLens's private rasters use it too, so don't call `getMap().setTransformRequest`: it would replace GeoLibre's and stop every layer's headers.
- **MapLibre only, except PMTiles.** The Mapbox, ArcGIS and Cesium renderers request tiles without them, and so does the desktop app's native WMS route, which fetches WMS tiles outside MapLibre. A remote PMTiles archive is read through one shared reader on MapLibre, Cesium and ArcGIS, so its range requests carry them on all three. Mapbox reads a vector archive itself, without them, and an archive GeoLibre signs for S3 is read through its signed URL, also without them.
- **A PMTiles layer read before its headers are set.** When a project is reopened, GeoLibre can draw a PMTiles layer before the plugin has set its headers. The first read then fails, and MapLibre doesn't read the archive again once `setLayerRequestHeaders` is called. Removing the layer drops its headers, so register the archive's URL with `setUrlRequestHeaders`, then remove the layer and add it again; GeoLibre doesn't keep the failed read, so the new layer reads the archive afresh. A token that expires mid-session needs only `setLayerRequestHeaders`: the next read carries the new one.
- **One archive, several layers.** Add Data splits a vector archive into one layer per source layer, and they all read the same archive. Headers set on one of them go with every read of it, but they belong to that layer: removing it stops them for the others. For an archive drawn by several layers, set them for its URL with `setUrlRequestHeaders` instead.
- **CORS.** A header turns a tile request into one the browser preflights, so the service must allow the app's origin and the header (for example `Access-Control-Allow-Headers: Authorization`).
- `setLayerRequestHeaders` returns false when there is no such layer or it has no tile URL or remote archive (a PMTiles archive held in memory or read from disk has no server to send them to, and one GeoLibre signs for S3 is read without them). It throws on a header name that isn't a valid token or that the browser sets itself (`Cookie`, `Host`, `Origin`, `Sec-*`, `Proxy-*` and the rest of the Fetch standard's forbidden names), a name given twice in different cases, a value with a line break or a character above U+00FF, or an unscoped tile URL.

#### A source the plugin draws itself

A plugin that adds its own source with `getMap().addSource` and doesn't mirror it into the layer store (a transient preview, say, that shouldn't be saved with the project) has no layer for `setLayerRequestHeaders` to name. `setUrlRequestHeaders` attaches the headers to the URL instead:

```typescript
const map = app.getMap?.();
app.setUrlRequestHeaders?.("https://tiles.example.org/preview/", {
  Authorization: `Bearer ${accessToken}`,
});
map?.addSource("preview", {
  type: "raster",
  tiles: ["https://tiles.example.org/preview/{z}/{x}/{y}.png"],
});

// In deactivate(): stop sending them.
app.setUrlRequestHeaders?.("https://tiles.example.org/preview/", null);
```

- Every tile and TileJSON request whose URL starts with the prefix carries the headers, whichever source asks, so set them before adding the source. So does every read of a remote PMTiles archive under the prefix, on every renderer but Mapbox. The prefix follows a layer's rule (a fixed host and the start of a path; a template is cut at its first `{`), and an unscoped one throws.
- They belong to the plugin, not to a layer or the project: held in memory, never saved, and sent until the plugin clears them with `null`, so clear them in `deactivate`. Calling it again for the same prefix replaces them, which is how a refreshed token is put in.
- Where a layer's own headers also match, the longer prefix wins, and on the same prefix the layer's do. The `MapLibre only` and `CORS` notes above apply here too.

## Plugin assets

A plugin can ship data files (a lookup table, a model, a sample dataset) inside
its own bundle and read them back as raw bytes:

```ts
// readPluginAsset?: (pluginId: string, relativePath: string) => Promise<Uint8Array | null>
const bytes = await app.readPluginAsset?.("my-plugin", "data/classes.json");
if (bytes) {
  const classes = JSON.parse(new TextDecoder().decode(bytes));
}
```

- For a plugin installed from the desktop filesystem (a zip archive or a
  development directory), the host reads the file out of that bundle. For a
  URL-installed plugin it fetches the file relative to the plugin's own
  base URL.
- It resolves `null` when the plugin is unknown or built-in, `relativePath` is
  absolute or escapes the plugin's bundle, the file does not exist or is larger
  than 50 MB, a URL read takes longer than 30 seconds, or the build cannot read
  bundles: the Mac App Store build always, and the web build for plugins
  installed from a zip (those keep only their entry and style sources).
- Pass your own plugin's id. All plugins share one JS context, so the host
  cannot verify the caller; this is a convention, not a security boundary.
- For a URL-installed plugin, `app.resolvePluginAssetUrl?.(pluginId, relativePath)`
  returns the URL `readPluginAsset` fetches, for code that needs a URL rather
  than bytes (a worker, a WebAssembly module). `relativePath` is a file path,
  not a URL: pass the raw file name and the host percent-encodes each segment,
  so `#`, `?`, `%` and spaces name the same file in both APIs. Do not
  pre-encode: `"data/my%20file.json"` names a file literally called
  `my%20file.json`, not `my file.json`. It returns
  `null` for a plugin installed from the desktop filesystem.

## Zarr layers

`addZarrLayer` renders a Zarr store (Zarr v2/v3 over HTTP) through **GeoLibre's own** `@carbonplan/zarr-layer` instance and mirrors the result into the Layers panel. It is the Zarr counterpart of `addCogLayer`. An Icechunk repository over HTTP(S) is added through the `icechunk` option (see below). Other stores that are not read from a URL, such as a kerchunk-backed cloud NetCDF or a folder on disk, reach the same renderer through an internal `store` option that this API does not expose, so they are added by GeoLibre's own panels rather than by a plugin.

Do not bundle `@carbonplan/zarr-layer` in a plugin: a second copy ships a duplicate numcodecs WASM payload, and adding the renderer's layer yourself with `getMap().addLayer()` produces a MapLibre **custom** layer, which has no paint properties for the Style panel to drive.

```typescript
export interface GeoLibreZarrLayerOptions {
  variable: string; // array to render (required)
  selector?: ZarrLayerSelector; // non-spatial dims, see "Selectors" below
  clim?: [number, number];
  colormap?: string | string[]; // named ramp ("viridis") or hex stops
  opacity?: number;
  zarrVersion?: 2 | 3;
  crs?: string; // e.g. "EPSG:32633"
  proj4?: string; // for a CRS with no built-in
  bounds?: [number, number, number, number]; // [xMin, yMin, xMax, yMax] in the store's CRS
  spatialDimensions?: { lat?: string; lon?: string };
  headers?: Record<string, string>; // authenticated stores (not with icechunk)
  icechunk?: { branch?: string }; // read the URL as an Icechunk repository
  beforeLayerId?: string;
}
```

```typescript
// A projected national grid: crs/proj4 are forwarded to the renderer, which
// reprojects on the GPU. Without them the store is read as WGS84 and lands in
// the wrong place.
const layerId = await app.addZarrLayer?.(
  "seNorge tmax",
  "https://example.no/senorge.zarr",
  {
    variable: "tmax",
    selector: { time: { selected: 0, type: "index" } },
    clim: [-30, 30],
    colormap: "viridis",
    crs: "EPSG:32633",
  }
);

// Drive a time slider without rebuilding the layer: the renderer keeps the
// chunks it already fetched. (`addZarrLayer` is optional, so guard the id.)
if (layerId) {
  await app.setZarrLayerSelector?.(layerId, { time: { selected: 12, type: "index" } });
}
```

`addZarrLayer` is headless: it does not open the Zarr panel (the user can still open it from **Add Data → Zarr Layer** to tweak colormap and color limits). It resolves with the new layer's id once the layer is registered, and rejects when `variable` is missing or the store cannot be read. The layer supports visibility, opacity, ordering, and removal from the Layers panel like any other layer.

With `icechunk` set, the URL names an Icechunk repository rather than a plain Zarr store. GeoLibre opens it on `branch` (default `"main"`) with its own reader and renders the variable as for any Zarr layer. The layer is recorded under `<repository>#icechunk=<branch>`, so it saves, restores, and binds to the Time Slider exactly like a repository added from the STAC Catalogs panel, and two branches of one repository are two layers. The repository must be public over HTTP(S): `headers` is rejected with `icechunk`, because the repository reader cannot send them. GeoLibre keeps one reader per repository and branch for the life of the page, so a later add of the same branch shows the snapshot read the first time, not commits made since, until the page reloads.

```typescript
await app.addZarrLayer?.("Precipitation", "https://example.org/stac/rasters/precip/precip.icechunk/", {
  variable: "precip",
  icechunk: { branch: "main" },
  selector: { t: { selected: 0, type: "index" } },
  clim: [0, 500],
});
```

### Selectors

`selector` picks one slice of each non-spatial dimension. On a `month` axis of 1-12, December is either of these:

- `{ month: { selected: 11, type: "index" } }`: by array position. The Time Slider and GeoLibre's own panels write this form.
- `{ month: { selected: 12, type: "value" } }`: by coordinate value. A string such as `{ band: "prec" }` is shorthand for it. The ArcGIS renderer reads positions only, and the 3D globe matches numbers, plus dates on an axis named `time`, but draws the first slice for other text. MapLibre reads a number that matches no coordinate as a position, so prefer the index form for numbers.

Avoid a bare number (`{ month: 12 }`): MapLibre matches it against the coordinate values first and falls back to a position, while the 3D globe and ArcGIS read it as a position. The panel's Selector (JSON) field takes the same forms, and editing it re-slices the layers already on the map.

### Click-to-value and region statistics

`queryZarrLayer` reads the layer's values under a GeoJSON geometry: a `Point` for Identify, a `Polygon` / `MultiPolygon` for zonal statistics. It is the read counterpart of `setZarrLayerSelector`, reaching the same live renderer by layer id.

```typescript
export type GeoLibreZarrQueryGeometry =
  | { type: "Point"; coordinates: [number, number] } // WGS84 lng/lat
  | { type: "Polygon"; coordinates: number[][][] }
  | { type: "MultiPolygon"; coordinates: number[][][][] };

// Dimension values to read instead of the slice on screen. A list per dimension
// (e.g. { month: [1, 7] }) nests the returned values by that dimension.
export type GeoLibreZarrQuerySelector = Record<
  string,
  | number
  | string
  | number[]
  | string[]
  | {
      selected: number | string | number[] | string[];
      type?: "index" | "value";
    }
>;

export interface GeoLibreZarrQueryOptions {
  signal?: AbortSignal; // cancel a query the user moved past
  includeSpatialCoordinates?: boolean; // default true
}

// { [variable]: values, dimensions, coordinates }
export interface GeoLibreZarrQueryResult {
  [variable: string]: unknown;
  dimensions: string[];
  coordinates: { [key: string]: (number | string)[] };
}
```

```typescript
// Identify: read the value under a map click, for the slice on screen.
map.on("click", async (event) => {
  const { lng, lat } = event.lngLat;
  const result = await app.queryZarrLayer?.(layerId, {
    type: "Point",
    coordinates: [lng, lat],
  });
  const [value] = (result?.sst as number[]) ?? [];
  showReadout(value); // undefined outside the store's grid
});

// Zonal statistics: every pixel inside a polygon, on another time slice.
const region = await app.queryZarrLayer?.(layerId, aoi.geometry, {
  time: { selected: 12, type: "index" },
});
```

The renderer already holds the store's grid, so it does the reprojection and fill-value masking: pass a WGS84 `[lng, lat]` straight from a map click rather than opening the store again with your own zarrita point read. Note the returned `coordinates` are in the store's **source** CRS (Web Mercator meters for EPSG:3857, degrees for EPSG:4326, source units for a custom-proj4 dataset), not WGS84.

Values come back **empty** rather than as an error for a geometry outside the store's grid, and for a layer whose first chunks have not loaded yet, so a query fired immediately after `addZarrLayer` resolves can be empty even though the id is live. `queryZarrLayer` itself resolves to `null` when no live Zarr layer has that id, and an aborted query **rejects** (an abort error), so guard the call if you cancel on every new click.

A `selector` passed here only scopes the read: the layer keeps rendering the slice it was on, so an Identify readout for another time does not disturb the map. Use `setZarrLayerSelector` when you do want the display to move.

The panel can also open a store from a folder on disk, via a **Browse folder** button next to the Zarr URL. It appears in the desktop app and in browsers with the File System Access API (Chromium), since reading a folder needs a filesystem API the plugin cannot supply; elsewhere the panel is unchanged. A local cube binds to the Time Slider like a remote one — its CF `units` are read out of the folder, because its recorded URL is an identifier rather than an address.

## Point cloud layers

`addPointCloudLayer` adds a point cloud as a GeoLibre LiDAR layer, the same way **Add Data → LiDAR**, the `?data=` deep link and dropping a file on the map do. The host's LiDAR control renders it, it is listed in the Layers panel, and the user styles it in the LiDAR panel. The source is one of:

- An HTTP(S) or `s3://` URL of a LAS/LAZ file, a **COPC** file (streamed by octree node for the current view), or an EPT `ept.json`. A URL layer is saved with the project and re-streamed when the project is reopened.
- A `File`, `ArrayBuffer` or `Uint8Array`, loaded in memory. Pass `fileName` (a `File` uses its own name); its extension picks the loader, so a `.copc.laz` name streams the cloud by octree node.

```typescript
export interface GeoLibrePointCloudLayerOptions {
  name?: string; // Layers panel name (default: the URL's file name, or fileName)
  fileName?: string; // loader file name for a File or bytes (.las, .laz, .copc.laz)
  zoomTo?: boolean; // fly to the point cloud once it loads (default true)
}

const id = await app.addPointCloudLayer?.("https://example.com/survey.copc.laz", {
  name: "Survey",
  zoomTo: false,
});
// The id works with the other layer methods: setLayerVisibility, removeLayer, ...
```

It resolves with the new layer's id once the point cloud has loaded, and rejects when the source is invalid or cannot be read (for example, a server that does not allow this origin through CORS). The URL must serve byte ranges for COPC streaming.

### Drawing point clouds yourself

For points the LiDAR layer does not model, or a custom point renderer, call `app.getMaplibreGlLidar()` to get **GeoLibre's own** `maplibre-gl-lidar` module instead of bundling it. Its `PointCloudLoader` and `CopcStreamingLoader` decode LAS/LAZ/COPC with the LAZ WebAssembly the host already serves, and its `LidarControl`, `LidarLayerAdapter` and `DeckOverlay` render on the host's single deck.gl instance. A bundled copy fails twice over: it carries a second deck.gl/luma.gl, which throws (luma.gl: "already initialized"), and it has to serve its own WebAssembly, which a plugin installed from a desktop folder cannot do (`resolvePluginAssetUrl` returns `null` there). For plain deck.gl layers, `app.getDeckGL()` is enough.

```typescript
const lidar = await app.getMaplibreGlLidar?.();
if (!lidar) throw new Error("This plugin requires a host with getMaplibreGlLidar support.");
const loader = new lidar.PointCloudLoader();
```

Both members are typed optional for forward-compatibility; call them with optional chaining.

## Iceberg layers

`addIcebergLayer` adds an Apache Iceberg table as a vector layer, the same way **Add Data → Iceberg** does in table mode (and the STAC panel does for `application/vnd.apache.iceberg+json` assets). The host reads it with DuckDB's `iceberg` and `spatial` extensions and renders the geometry column as GeoJSON. `url` is the table's metadata JSON (an `http(s)` URL).

```typescript
export interface GeoLibreIcebergLayerOptions {
  name?: string; // Layers panel name (default: the table name derived from the URL)
  rowLimit?: number; // maximum rows read (default 5,000, clamped by the host)
  zoomTo?: boolean; // fly to the layer once it loads (default: the project's zoom-to-new-layers preference)
  signal?: AbortSignal; // abandon the load; no layer is added once it aborts
}

const id = await app.addIcebergLayer?.("https://example.com/warehouse/t/metadata/v3.metadata.json", {
  name: "Parcels",
  rowLimit: 20_000,
});
```

The table is read **unsigned**: the host does not sign the metadata URL or the data files it points to. A catalog that protects its tables with a token (for example a signed-URL catalog such as Planetary Computer) is not supported yet.

It resolves with the new layer's id, and rejects when the URL is not `http(s)`, the table cannot be read, it has no geometry column, or `signal` aborts. The layer is a snapshot capped at `rowLimit`, is saved with the project, and is never refreshed on a timer; reloading it is a manual action. The method is typed optional for forward-compatibility; call it with optional chaining.

## Driving a layer's own time dimension from the Time Slider

The Time Slider understands three kinds of temporal layer. Two are built in: a **vector** layer filtered by a timestamp property, and a **raster time series** of dated sources the dock steps between. The third is for a layer that is _one store_ with time as an **internal dimension** — a Zarr data cube, or a plugin's own frame-based layer — where the timeline picks a slice rather than a source.

That third kind is expressed as a **temporal adapter**:

```typescript
export interface TemporalLayerAdapter {
  getTimeValues: () => ReadonlyArray<Date | number | string>; // the time coordinate, in index order
  setTime: (date: Date) => void | Promise<void>; // apply a date to the layer
  dimension?: string; // the axis name, default "time"
  granularity?: "hour" | "day" | "month" | "year"; // stepping unit; derived from the axis span when omitted
  displayUnits?: ("hour" | "day" | "month" | "year")[]; // units offered by the slider's granularity controls
}
```

The slider owns the snapping: it reads `getTimeValues()`, finds the index nearest the current date, and calls `setTime()` with **that slice's own date**, skipping a tick that lands on the slice already showing. So a daily cube under a month-stepping timeline costs one chunk fetch per changed index, not one per tick. Calls are throttled while the handle is dragged, with the trailing edge always applied. Accepted value forms are `Date`s, epoch seconds/milliseconds, bare calendar years, and date strings.

A Zarr layer added with `addZarrLayer` **registers its own adapter** for its `time` axis (decoding CF `units` such as `"days since 1970-01-01"` from the store's metadata), so it needs no call here. Use `registerTemporalLayer` for a custom layer you render yourself:

```typescript
const times = frames.map((frame) => frame.timestamp); // Date[] | number[] | string[]

const detach = app.registerTemporalLayer?.(
  layerId,
  {
    dimension: "time",
    getTimeValues: () => times,
    setTime: (date) => showFrame(nearestFrame(date)),
  },
  { bind: true }
);
```

Registering makes the layer **bindable**: the Layers panel's row menu gains "Bind time dimension to Time Slider". Passing `{ bind: true }` binds it immediately and opens the dock, which is usually what a plugin that just loaded a cube wants. The binding is persisted on `layer.metadata.timeBinding` (as `{ kind: "selector", dimension, min, max, granularity }`) so it survives a project round-trip; the time values themselves are not persisted, because they belong to the data store — re-register the adapter when the layer is recreated and the timeline picks it back up.

Call the returned function, or `app.unregisterTemporalLayer?.(layerId)`, to drop the adapter. Removing the layer does it too.

A bound cube shares the timeline with any vector bindings and dated overlays: the track spans the union of their extents, and the widest dataset sets the stepping granularity.

**Closing the dock again.** A dock that a binding opened closes itself once the last temporal layer is gone, so it never lingers over a map with no timeline. Removing the bound layer is enough; if your plugin keeps the layer and only drops its binding, clear `layer.metadata.timeBinding` as well as unregistering the adapter. A dock the _user_ opened from the Plugins menu is left alone, and so is one that still has raster sources of its own or a KML `<TimeSpan>` overlay to drive.

## Reading, following and setting the Time Slider

A plugin that renders its own time-dependent content (a deck.gl animation, a chart) can share the Time Slider's clock instead of shipping a second time bar. The calls below work while the Time Slider dock is open; none of them opens it (use `app.activatePlugin?.("maplibre-gl-time-slider")` for that).

```typescript
// Where is the timeline? null while the dock is not open.
const state = app.getTimelineState?.();
// { time: Date, start: Date, end: Date, playing: boolean, granularity: "hour" | "day" | ... }

// Follow it. Called once per change (marker, range, granularity or play state),
// including every playback step; dock edits that leave those values alone do not
// fire it. Does not fire for the current state, so read it first.
const unsubscribe = app.onTimelineChange?.((s) => render(s.time));

// Move it. Clamped to the range and snapped to the nearest step; returns false
// when the dock is not open or the date is invalid.
app.setTimelineTime?.(new Date("2026-03-01T08:30:00Z"));

// Play or pause. Returns false when the dock is not open.
app.setTimelinePlaying?.(true);

// Set the range, for example to step sub-hour data by the minute. `granularity`
// ("second" | "minute" | "hour" | "day" | "month" | "year") and `interval` (a
// positive integer number of units per step) are optional; without a
// granularity the unit is derived from the span.
app.setTimelineRange?.({
  start: new Date("2026-03-01T08:00:00Z"),
  end: new Date("2026-03-01T09:00:00Z"),
  granularity: "minute",
});

// Change only the step unit. The dock offers the unit if it does not yet.
app.setTimelineGranularity?.("second");

// Give the range back (see "A range you set is held" below).
app.clearTimelineRange?.();
```

All dates are plain `Date` copies, and `granularity` is a string, so the dock control's own types are not part of the API. A subscription follows the dock across a project load, which replaces the control; whenever the dock opens or is replaced while you are subscribed, your listener is called once with its state. Closing the dock does not call it. A listener may move the timeline, but must not keep moving it on every call: after 1000 nested changes in one pass the rest are dropped with a warning. The subscription is dropped when your plugin deactivates (call the returned function earlier if you are done). After deactivation, `setTimelineTime`, `setTimelinePlaying`, `setTimelineRange`, `setTimelineGranularity` and `clearTimelineRange` return false and change nothing. Typed optional for forward-compatibility; call everything with optional chaining. With a regular range, the Time Slider steps by second, minute, hour, day, month or year, so the marker lands on those steps. With an explicit date list, it steps between those dates, and the gaps can be irregular. Each step keeps its exact timestamp.

**Step units.** When the range comes from the data (bound layers, data cubes, KML frames, `registerTemporalLayer`), the dock picks the step from the span: `second` below 5 minutes, `minute` below 2 hours, `hour` up to 2 days, `day` up to 120 days, `month` up to 3 years, `year` beyond (a single instant keeps `hour`). That keeps the track at a few hundred steps at most. The unit it needs is added to the dock's unit pills, and a sub-hour unit also adds the coarser sub-hour units and `hour` so the user can zoom out. The default pills (year, month, day) are unchanged.

**A range you set is held.** `setTimelineRange` returns true once the dock has the new range, and fires `onTimelineChange` like any other change. It returns false, changing nothing, when the dock is not open, when your plugin is no longer active, or when the request is invalid (a date that is not valid, `start` not before `end`, an unknown unit, an `interval` that is not a positive integer). While the range is held, the dock does not recompute it from bound layers, data cubes or time-overlay frames, so layers that come and go do not undo it. It is released when you call `clearTimelineRange`, when another plugin calls `setTimelineRange` (the last caller holds it), or when your plugin deactivates. On release the dock gets the range it had before your first call back, then derives it from the bound layers again if there are any. A range held for a dock that is then closed or replaced (a project load, or another plugin replacing the dock's timeline configuration) is dropped without being restored. `clearTimelineRange` returns true when a range held for your plugin was released. `setTimelineGranularity` is lighter: like a click on the dock's own unit pills it is not held, so a later change to the bound layers may reset the unit, unless a range is held.

## Activating and deactivating other plugins

```typescript
await app.activatePlugin?.("maplibre-gl-time-slider");
app.deactivatePlugin?.("maplibre-gl-time-slider");
```

`activatePlugin` takes an optional second argument, a project-state patch applied once the target is active; it resolves false when the plugin is unavailable, refuses to activate, or rejects the state. `deactivatePlugin` is its counterpart and returns true when the plugin ended up inactive.

Neither may target the **calling** plugin: `activatePlugin` on yourself is meaningless, and deactivating yourself would unmount the code still on the stack. Both return false in that case.

## Custom (WebGL) layers and paint ownership

`registerExternalNativeLayer` mirrors a layer the plugin added to the map itself into GeoLibre's layer store, so it appears in the Layers panel and persists with the project:

```typescript
export interface GeoLibreExternalNativeLayerRegistration {
  id: string;
  name: string;
  type?: GeoLibreLayer["type"]; // closest built-in type, e.g. "raster"
  nativeLayerIds: string[]; // the MapLibre layer id(s) you added
  source?: Record<string, unknown>;
  sourceIds?: string[];
  sourceId?: string;
  geojson?: FeatureCollection; // for vector layers
  beforeId?: string;
  opacity?: number;
  style?: Partial<LayerStyle>;
  metadata?: Record<string, unknown>;
  sourcePath?: string;
  paintMode?: "geolibre" | "plugin"; // see below
  paintBridge?: {
    // see below
    setOpacity?: (opacity: number) => void;
    setVisibility?: (visible: boolean) => void;
    restore?: (beforeId?: string) => void;
  };
}
```

A plugin that renders with its own MapLibre `CustomLayerInterface` — a WebGL layer that draws its own pixels — registers it the same way:

```typescript
const layer = new MyWebGLLayer({ id: "my-layer" });
app.getMap?.()?.addLayer(layer);

app.registerExternalNativeLayer?.({
  id: "my-layer",
  name: "My WebGL layer",
  type: "raster",
  nativeLayerIds: ["my-layer"],
  // The layer has no MapLibre paint properties, so GeoLibre must not offer
  // paint editors that cannot reach it.
  paintMode: "plugin",
  // Optional: keep the Opacity sliders live and survive basemap style swaps.
  paintBridge: {
    setOpacity: (opacity) => layer.setOpacity(opacity),
    setVisibility: (visible) => layer.setActive(visible),
    restore: (beforeId) => {
      const map = app.getMap?.();
      if (map && !map.getLayer(layer.id)) map.addLayer(layer, beforeId);
    },
  },
});
```

- `paintMode: "plugin"` tells the Style panel that the plugin paints the layer. It then shows only the controls that actually apply — insert-below, zoom range, and (with a bridge) opacity — instead of raster brightness/saturation/contrast/hue sliders that silently do nothing. Visibility, reordering, and removal keep working from the Layers panel; MapLibre honors `visibility` and the zoom range on a custom layer.
- `paintBridge` supplies the setters GeoLibre calls when the user changes opacity or visibility, plus an optional `restore(beforeId)` hook called during layer sync when a full style swap (such as a basemap change) has removed a registered native layer from the map. Supplying `setOpacity` keeps the Opacity slider in both the Layers and Style panels; omitting it hides the slider rather than leaving an inert one. Supplying a bridge implies `paintMode: "plugin"`.
- A style swap drops a custom layer without calling its `onRemove`, and `map.addLayer` calls its `onAdd` again. Make `onAdd` safe to run twice (release or reuse the earlier GL resources and map listeners), or build a fresh layer with the same id in `restore`. GeoLibre calls `restore` on each layer sync while a registered layer is missing, and pushes the current opacity and visibility once the layer is back.
- The setters are called only when the value changes, not on every layer sync, and they are held outside the layer record (functions cannot be serialized into a project file). Re-register the layer after a project reload to restore the bridge, and call `unregisterExternalNativeLayer(id)` from `deactivate`.

For Zarr specifically, prefer `addZarrLayer` above: the host's renderer already integrates with the panels, so no custom layer or bridge is needed.

## Built-in control panels

Plugins can open GeoLibre's existing `bookmark`, `search`, `measure`, `minimap`,
and `print` panels through the host API. The Controls menu checkmarks follow
the shared visibility state for bookmark, search, measure, and minimap, so a
plugin does not need to create a second control. `print` opens the scripting
API's Print control, which is separate from Project > Print Layout. Opening an
open panel is a no-op; controls initialize asynchronously.
These methods are optional on older hosts, so use optional chaining:

```ts
activate(app) {
  app.openControlPanel?.("minimap", { zoomOffset: -6, width: 320, height: 220 });
}

// Later, read or close the same panel the menus control.
const visible = app.isControlPanelVisible?.("minimap");
app.closeControlPanel?.("minimap");
app.openControlPanel?.("bookmark");
```

Only `minimap` and `measure` accept options. `zoomOffset` is relative to the
main map: a more negative value gives a wider overview. It defaults to `-4`
(clamped to `-12..4`); `width` (`140..600`) and `height` (`100..480`) default to
`250` and `180` pixels and must be positive finite numbers. The zoom offset must
also be finite. `minimap` also accepts `position` (`top-left`, `top-right`,
`bottom-left`, `bottom-right`), `datasetMode` (`same`, `custom`, `basemap`),
`layerIds` (layer ids rendered in `custom` mode), and `basemapStyleUrl` (an
alternate overview basemap). Calling `openControlPanel("minimap", options)`
again updates the existing overview, retaining omitted options. The options
survive basemap changes and reset when the Minimap is closed.

Both take `collapsed: true` to show only the control's on-map button. For
Measure that also leaves the tool idle, so map clicks do not place points until
the viewer opens it. Measure also takes `distanceUnit` (`meters`, `kilometers`,
`miles`, `feet`, `yards`, `nautical-miles`; default `kilometers`) and `areaUnit`
(`square-meters`, `square-kilometers`, `square-miles`, `hectares`, `acres`,
`square-feet`; default `square-kilometers`). New units rebuild an open Measure
control, which clears its measurements; they reset when it is closed.

```ts
app.openControlPanel?.("measure", { collapsed: true, distanceUnit: "feet", areaUnit: "acres" });
```

Panel visibility and these options are session UI state and are not saved with
the project.

## Right sidebar panels

A plugin can register a native right-sidebar panel that docks beside the built-in Style panel and behaves like a first-class part of the workspace, instead of emulating one with a fixed overlay. The host renders the panel chrome (a header with collapse and close buttons, a collapsible rail, and a resize handle); the plugin owns only the body.

```typescript
export const myPlugin: GeoLibrePlugin = {
  id: "my-workbench",
  name: "Workbench",
  version: "0.1.0",
  activate(app) {
    // Register once, then open. registerRightPanel returns an unregister fn.
    this._unregister = app.registerRightPanel?.({
      id: "my-workbench",
      title: "Workbench",
      defaultWidth: 360,
      render(container) {
        const button = document.createElement("button");
        button.textContent = "Run analysis";
        container.appendChild(button);
        // Optional cleanup, run when the panel closes or is unregistered.
        return () => button.remove();
      },
      onOpen() {},
      onCollapse() {},
      onClose() {},
    });
    app.openRightPanel?.("my-workbench");
  },
  deactivate(app) {
    app.closeRightPanel?.("my-workbench");
    this._unregister?.();
  },
} as GeoLibrePlugin & { _unregister?: () => void };
```

Notes:

- `render(container)` is called once with an empty element you fill with plain DOM. An external plugin cannot share GeoLibre's React instance, so the contract is DOM, not a React node. The container stays mounted across collapse, so any state in your DOM persists; the returned cleanup runs on close or unregister.
- Only one plugin panel is active at a time. The built-in panel on the side the plugin panel is docked (Layers on the left, Style on the right) collapses to its rail while the plugin panel is expanded next to it, and restores when the plugin panel moves to the other side, collapses to its own rail, or closes.
- `openRightPanel(id)` makes the panel active and expanded (it also expands a collapsed panel); `collapseRightPanel(id)` collapses it to its rail without closing; `closeRightPanel(id)` releases the workspace; `getActiveRightPanel()` returns the active id or `null`.
- The panel is a flex sibling of the map, so opening it shrinks the map view (the map keeps filling the remaining space); no manual map padding is required.
- **Dock position:** a panel docks at one of four positions (left to right): `left-of-layers`, `right-of-layers` (between Layers and the map), `left-of-style` (between the map and Style), or `right-of-style` (the default). Set `dock` on the registration to choose the initial position. The user steps the panel between positions at runtime with the two move buttons in the panel header (disabled at the ends), and a plugin can set it directly with `app.setActiveRightPanelDock?.(...)`. The position resets to the panel's declared `dock` when it closes or another panel opens.
- **Shared-rail modes (`replace-style` / `replace-layers`):** two non-positional docks for workbench-style plugins that want to feel like a first-class sidebar workspace rather than a second rail beside Style (right) or Layers (left). Register with `dock: "replace-style"` (or `"replace-layers"`) and the host shows a single rail on that edge listing both your panel and the built-in panel; selecting one expands it while the other stays as a rail entry. The two are mutually exclusive, so the user never sees two adjacent rails. The built-in panel starts collapsed so the workbench reads as the active workspace, and the user can expand it (which collapses the workbench) at any time. Everything else (chrome, resize, collapse, close, lifecycle hooks) is unchanged.
- **Switching modes at runtime:** the modes are not exclusive choices baked in at registration. In a positional dock the panel header shows a **merge** button that joins the shared rail on its current side — a layers-side panel (`left-of-layers`/`right-of-layers`) joins the Layers rail, a style-side panel the Style rail. In a shared rail it shows a **detach** button that pops the panel back out to a movable positional panel on the same side (`right-of-layers` / `right-of-style`), where the left/right move buttons return. A plugin can drive the same switch with `app.setActiveRightPanelDock?.("replace-style" | "replace-layers" | "right-of-style" | ...)`. The shared rails are not part of the left/right _step_ sequence (the arrows only walk the four positional docks); merge/detach is the way in and out.
- These methods are typed optional for forward-compatibility with host variants that have no right sidebar, so call them with optional chaining (`app.registerRightPanel?.(...)`).

## Toolbar menus

A plugin can add its own top-level menu button to the GeoLibre banner (beside Project / Edit / View / Plugins), with nested submenus and action items. Register the menu in `activate` and unregister it in `deactivate`:

```typescript
const unregister = app.registerToolbarMenu?.({
  id: "my-plugin-menu",
  label: "Workbench",
  items: [
    {
      id: "open",
      label: "Open workbench",
      onSelect: () => app.openRightPanel?.("my-workbench"),
    },
    {
      type: "submenu",
      id: "tools",
      label: "Tools",
      items: [
        {
          id: "qa",
          label: "Data QA",
          onSelect: () => app.openFloatingPanel?.("my-qa"),
        },
      ],
    },
    { type: "separator" },
    { id: "about", label: "About", disabled: false, onSelect: () => {} },
  ],
});
```

Each item is an **action** (`onSelect`, the default when `type` is omitted), a **submenu** (nested `items`), or a **separator**. Items typically open a right panel or a floating panel, but `onSelect` can run anything. Re-registering the same `id` replaces the menu, so you can rebuild it as your plugin's state changes.

Menus from **external plugins** (loaded from a zip, a manifest URL, or a bundled drop-in) render at the end of the banner, after the Help menu, so third-party menus sit together past the built-in menus. Menus from built-in plugins render beside the built-in menus. The host decides placement from the menu's owning plugin, so you do not need to do anything special.

The user decides whether an external plugin's menu occupies the banner. Each installed plugin that has registered a menu gets a **Show menu in toolbar** switch in its Plugins → Installed entry; turning it off moves the plugin's menus into that entry as submenus, with the same items. The choice is remembered per plugin on the device. Built-in plugin menus always stay in the banner. Since your menu may end up nested a level deeper, keep its top level short and consider [adding items to a built-in menu](#adding-items-to-built-in-menus) instead when you only have a few actions.

Every `label` (the menu button's, a submenu trigger's, an action's) accepts a **getter function** as well as a plain string, the same way panel titles do:

```typescript
app.registerToolbarMenu?.({
  id: "my-plugin-menu",
  label: () =>
    app.translate?.("plugin.my-plugin.menu", "Workbench") ?? "Workbench",
  items: [
    {
      id: "open",
      label: () =>
        app.translate?.("plugin.my-plugin.open", "Open workbench") ??
        "Open workbench",
      onSelect: () => app.openRightPanel?.("my-workbench"),
    },
  ],
});
```

The host re-reads every label each time it renders the menu tree, and it re-renders on a language change, so a getter follows the app language without your plugin re-registering its menu. A plain string is frozen at registration time. A getter that throws or returns nothing usable degrades to the item's id path and warns once, so a broken label cannot make the menu disappear.

## Adding items to built-in menus

Most plugins do not need a top-level menu of their own. Like a QGIS plugin that adds itself to the Vector or Raster menu, a plugin can add items to one of GeoLibre's built-in menus instead:

```typescript
const unregister = app.registerMenuContribution?.({
  id: "my-plugin-processing",
  menu: "processing", // "addData" | "processing" | "controls"
  items: [
    {
      id: "run",
      label: "Run analysis…",
      onSelect: () => app.openRightPanel?.("my-workbench"),
    },
  ],
});
```

The host always nests the items under a submenu named after your plugin, placed after a separator at the end of the target menu, and sorts plugin submenus alphabetically. A plugin cannot insert loose items between the built-in entries or reorder them. Several contributions from the same plugin to the same menu share one submenu, with a separator between them. Contributions with no items are not shown.

Items use the same shape as [toolbar menus](#toolbar-menus): actions, submenus and separators, with optional icons and label getters that follow the app language. Register in `activate` and call the returned function (or `app.unregisterMenuContribution?.(id)`) in `deactivate`; re-registering the same `id` replaces the contribution. Ids are global, like toolbar menu ids, so prefix them with your plugin id; the host warns when one plugin's id replaces another's, and `unregisterMenuContribution` only removes contributions your own plugin registered. The host also drops a plugin's contributions when it is deactivated or its activation fails, so a missed disposer cannot leave stale items behind. A `menu` the host does not recognize (for example, one added in a newer GeoLibre) logs a warning and is ignored rather than failing your activation. Like toolbar menus, contributions are hidden in the read-only viewer and when a deployment does not grant `plugins:install`.

## Processing providers

A plugin can publish **typed processing tools** that the host runs like its own: they appear in the Processing menu under *Provider tools…*, the host asks before an automated run of a permissioned tool and before any `destructive` one, and the history records provenance (provider id, engine version, SHA-256 of each input layer, output layer ids, actor). The contract lives in `@geolibre/core` (`ProcessingToolProvider`, `ProviderToolDescriptor`, `ProviderJobHandle`, `ProvenanceRecord`) so an engine can be anything: client code, a sidecar job, or an external program behind a process boundary.

```typescript
const dispose = app.registerProcessingProvider?.({
  id: "my-plugin-engine", // prefix with your plugin id; ids are global
  name: "My engine",
  version: "1.0.0",
  engine: { id: "my-engine", version: "2.3.0" },
  tools: [
    {
      id: "buffer",
      name: "Buffer",
      parameters: [
        { id: "layer", label: "Input layer", type: "layer", required: true },
        { id: "distance", label: "Distance (m)", type: "number", default: 100 },
      ],
      inputs: [{ id: "layer", label: "Input", kind: "vector", required: true }],
      outputs: [{ id: "out", label: "Output", kind: "vector" }],
      executionMode: "inline",
      permissions: ["write-project"],
    },
  ],
  async run(toolId, parameters, ctx) {
    const layer = ctx.layers.find((l) => l.id === parameters.layer);
    const startedAt = new Date().toISOString();
    return {
      id: crypto.randomUUID(),
      onProgress: () => () => {},
      cancel: async () => {},
      result: Promise.resolve({
        outputs: [{ id: "out", kind: "vector", geojson: bufferSomehow(layer!.geojson!) }],
        diagnostics: [],
        provenance: {
          providerId: "my-plugin-engine",
          toolId,
          engine: { id: "my-engine", version: "2.3.0" },
          parameters,
          startedAt,
          finishedAt: new Date().toISOString(),
        },
      }),
    };
  },
});
```

`parameters` use the same `AlgorithmParameter` vocabulary as the built-in Vector tools, so the host renders the form; `layer`-typed parameters are resolved to layers in `ctx.layers` and hashed into the provenance. `permissions` decide when the host asks first: a `user`-initiated run of a `write-project` tool proceeds silently, an automated actor (assistant, MCP client, plugin) is asked first, and `destructive` tools are always confirmed. Today the Processing menu, the provider tools dialog and `runProviderTool` read the registry; the descriptor carries ports and permissions so the Model Builder, batch runner and assistant can adopt the same tools later without a second contract. Register in `activate`; the host releases a plugin's providers on deactivate or failed activation, and the returned disposer only removes your own registration. Vector outputs are added as layers marked as processing outputs; `file` and `value` outputs are recorded only.

Plugins **bundled with the host** that drive the **processing sidecar** (desktop and Docker builds) use `app.fetchSidecar?.(path, init)`: the host attaches the per-launch token and rejects when the deployment denies `processing:run` or the sidecar is off, so the plugin never handles the token or the base URL. External plugins (zip or manifest) do not receive `fetchSidecar`, because the token authorises every sidecar route; they contribute tools through `registerProcessingProvider` and run them with their own engine. `GET /providers` lists the sidecar's external-engine adapters with typed tool catalogues (the base seam ships none; an adapter subclasses `ProviderAdapter` in `backend/geolibre_server/geolibre_server/providers/`); `POST /providers/{id}/jobs`, `GET .../jobs/{job}`, `POST .../cancel` and `GET .../outputs/{output}` follow the Whitebox job lifecycle. The host's own vector buffer provider (`apps/geolibre-desktop/src/lib/processing/vector-buffer-provider.ts`) is the reference implementation of a provider registered through `registerProcessingProvider`.

## Receiving dropped files

A plugin that reads a format the core does not know can receive that format when a user drops it on the map, on web and desktop alike. Project files are still opened first; every other file is offered to the registered handlers before the built-in groups (rasters, point clouds, vector files and so on) see it:

```typescript
const unregister = app.registerFileHandler?.({
  id: "my-plugin-taskdata",
  name: "ISOXML TaskData",
  extensions: [".zip", ".xml", ".bin"],
  // Only claim what you recognize. A shapefile zip is not yours, so return [].
  claim: (files) =>
    files.filter(
      (file) =>
        file.entries?.some((entry) => /(^|\/)TASKDATA\.XML$/i.test(entry)) ||
        /^TASKDATA\//i.test(file.path ?? ""),
    ),
  open: async (files) => {
    for (const file of files) parseAndAddLayers(file.name, await file.arrayBuffer());
  },
});
```

- `extensions` is a cheap, case-insensitive pre-filter: only files that match are offered, so `claim` never runs for a file you could never take. It must list at least one extension.
- `claim` gets every matching file in the drop, so it can take a multi-file set, and returns the files it takes. An empty list means "not mine". Each file has a `name` and `size`; a readable `.zip` also has `entries`, the paths inside the archive, read from its central directory without loading the archive. Decide by these, since `.zip` is shared with the core. A `claim` that throws counts as "not mine".
- `open` gets the claimed files, which add `arrayBuffer()` and `text()`. The drop status then says "Opened by" and your `name`. If `open` rejects, the error is shown under your `name` and the files stay claimed.

The host only lists a `.zip`'s central directory for `entries` and never inflates an entry. A handler that unpacks the archive in `open` is the one reading untrusted bytes, so it should:

- reject entries with a `..` segment, a backslash separator or an absolute path (`/etc/x`, `C:\x`), so nothing lands outside the folder you meant. Your unzip library may also decode a name differently from `entries`, so check the names it returns, not only the listed ones;
- check the entry count and the declared sizes, per entry and in total, before inflating anything;
- inflate with a bounded read (stop at the size you allow), because a declared size can lie.

Handlers run in registration order, and a file one handler claims is not offered to the next. Everything nobody claims loads as it would without any handlers, so a shapefile zip still loads as a shapefile.

Files inside a dropped folder also have a `path` relative to the drop, such as `TASKDATA/TLG00001.BIN`. The path starts with the dropped folder's own name and always uses `/`, on every platform. Hidden entries and `__MACOSX` are skipped, and very deep or very large folders are cut off, so do not rely on seeing every file of a huge tree. When a handler claims any file of a folder, the whole folder counts as handled and its other files are not loaded. When no handler claims any, the folder goes to the built-in groups as usual.

Register in `activate` and call the returned function (or `app.unregisterFileHandler?.(id)`) in `deactivate`; re-registering the same `id` replaces the handler. Ids are global, so prefix them with your plugin id; `unregisterFileHandler` only removes handlers your own plugin registered. The host also drops a plugin's handlers when it is deactivated or its activation fails. Drops are still blocked before any handler runs in the read-only viewer and when a deployment does not grant `data:add`.

### Files loaded by URL

The same handlers also receive a file GeoLibre downloads for `?data=` or the embed `addData` command. After the download, and before the built-in loaders classify it, the file is offered to the handlers exactly as a dropped file is: the `extensions` filter, then `claim`, then `open`, with the same error handling. The file name is the `Content-Disposition` filename when the response has one, otherwise the last segment of the URL path, so a URL that ends in `.zip` reaches a handler whose `extensions` include `.zip`, and `claim` sees the archive's `entries`. A download GeoLibre recognizes as a zip (by extension, content type, filename or the zip signature) is offered as a `.zip` even when its URL has no extension, such as a signed link that returns `application/zip`. No other format is guessed. A URL the built-in loaders take by its extension (`.tif`, `.tiff`, `.cog`, `.pmtiles`, `.parquet`, `.geoparquet`, `.las`, `.laz`, and EPT `ept.json` URLs) is loaded before any download, so an `extensions` filter never sees it; a `dataType` hint still routes such a URL to its handler. A file no handler claims loads as it would without any handlers. The same 250 MB download limit applies as for any other URL.

A handler only sees URL loads while its plugin is active. External plugins are never active by default, so a link that relies on one must activate it: add `&plugin=<name>` for a built-in plugin or one from the plugin registry, or open a `?url=` project that lists the plugin as active. A plugin installed from a file cannot be activated by `?plugin=`; use the project.

A URL with no extension, such as a signed link or an API endpoint, cannot be matched by `extensions`. Declare a `dataTypes` hint name for it:

```typescript
app.registerFileHandler?.({
  id: "my-plugin-taskdata",
  name: "ISOXML TaskData",
  extensions: [".zip", ".xml"],
  dataTypes: ["isoxml"],
  claim: (files) => files.filter((file) => file.entries?.some((e) => /TASKDATA\.XML$/i.test(e))),
  open: async (files) => parseAndAddLayers(files[0].name, await files[0].arrayBuffer()),
});
```

```text
https://web.geolibre.app/?data=https%3A%2F%2Fapi.example.com%2Fdownload%2F42&dataType=isoxml&plugin=my-plugin-name
```

When a URL carries `dataType=isoxml` and a registered handler declares that name, the downloaded file goes straight to that handler's `open`, without the extension filter and without `claim`. Because `claim` never runs, `open` must check that the bytes are really what it expects and reject otherwise. Names are lower-case letters, digits and hyphens, at most 32 characters; invalid names are ignored with a warning. A hint in `?dataType=` or in `addData` is trimmed and compared case-insensitively (`IsoXml` means `isoxml`). `lidar` is built in and cannot be declared. If two handlers declare the same name, the first one to declare it keeps it; replacing a handler keeps the hints it owned and never takes one another handler owns. A hint no handler declares is ignored. `dataType` pairs with `data` by position, and the embed `addData(url, { dataType })` option takes the same names. A hint that a handler declares cannot be combined with a `style`, since the plugin opens the file itself; the load fails before downloading, and no style is requested. A hint no handler declares, and `lidar`, are not affected. A malformed hint (not lower-case letters, digits and hyphens, or longer than 32 characters) is ignored with a console warning, both in `?dataType=` and in the embed `addData` option.

`?data=` loads at startup, before every plugin has activated, so every download outside the read-only viewer waits for plugin activation (the project restore and the `?plugin=` link, including registry plugins that still need a trust decision) before it is offered to the handlers, even when no handler is registered yet, because a handler may be about to register. The wait has one absolute limit of 15 seconds, counted from the first load; after that, or as soon as activation has finished, later loads do not wait. A URL that needs no download, such as a `.tif` URL, never waits. `open` returns no layers: the handler adds its own, and `addData` resolves with the ids of the layers that appeared. The layers counted as the handler's are the ones that appear while its `open` runs. A layer the user adds before `open` starts or after it returns is left alone, but one the user adds while `open` runs cannot be told apart from the handler's, so it is counted as the handler's. If `open` rejects, or the load is aborted, the layers the handler added are removed and the load fails with the error under your `name`.

A file loaded by URL is untrusted input, exactly like a dropped file. Anyone who can get a user to open a shared `?data=` link, or a host page that is allowed to send `addData`, can make bytes of its choosing reach `claim` and `open` of every active plugin's handler (and, with a `dataType` hint, `open` of the plugin it names, without `claim`). Treat the bytes, the file name and the zip entries as hostile: validate before parsing, bound memory and time, and never run or evaluate their content.

URL loads run one at a time (the startup `?data=` load and the embed `addData` command share one queue), so a handler never runs for two URL loads at once.

URL loads reach handlers only where drops are allowed: not in the read-only viewer (`layout=viewer`) and not when a deployment does not grant `data:add`. There the file loads as it would without handlers.

## Following the app language

The GeoLibre UI is translated with react-i18next, but a plugin renders its panels as plain DOM and cannot use the host's React hooks. Four methods bridge that gap:

```typescript
// The active catalog code ("en", "zh", "pt-BR", ...).
const locale = app.getLocale?.() ?? "en";

// Resolve a key, falling back to your own English text when no catalog has it.
const title =
  app.translate?.("plugin.my-plugin.title", "Workbench") ?? "Workbench";
const label = app.translate?.("plugin.my-plugin.count", "{{n}} features", {
  n: 3,
});

// Re-render when the user switches language. Returns an unsubscribe function —
// call it from `deactivate`, or the listener keeps re-rendering DOM you no
// longer own.
const stop = app.onLocaleChange?.((next) => renderPanel(container, next));

// Ship your own translations (call once, from `activate`). Flat dotted keys per
// locale; `translate` then resolves them in that language.
app.registerTranslations?.({
  de: {
    "plugin.my-plugin.title": "Werkbank",
    "plugin.my-plugin.count": "{{n}} Objekte",
  },
  fr: {
    "plugin.my-plugin.title": "Atelier",
    "plugin.my-plugin.count": "{{n}} entités",
  },
});
```

Conventions:

- **Always pass your own English text as `defaultValue`.** It is what renders in a language you ship no translation for, and on a host that predates these methods, so translations are an upgrade, not a prerequisite.
- **Namespace your keys by plugin id** (`plugin.<your-id>.<something>`) so they cannot collide with the host's own keys. `registerTranslations` enforces this: it accepts only string values under `plugin.<id>.` and drops (with a console warning) anything else.
- **The host's catalogs win.** A key GeoLibre's bundled catalogs already define keeps the host's text, and `registerTranslations` never overwrites an existing entry. Registrations last for the session; registering the same key again is a no-op, so do it once rather than on every activation.
- Plural keys work as they do in the host: register `plugin.my-plugin.items_one` / `plugin.my-plugin.items_other` (and the extra forms languages such as Russian or Arabic need) and pass `{ count }` in `params`.
- These methods are typed optional like the rest of the API, so call them with optional chaining and keep a literal fallback.
- Panel titles and toolbar labels take getters precisely so they can call `app.translate?.()` and stay current; use those rather than re-registering on every language change. DOM you build once (buttons, hints, status lines) should be re-labelled from an `onLocaleChange` listener.

Built-in plugins (in `packages/plugins`) follow the same contract with two helpers exported from `@geolibre/plugins`:

- `createPluginTranslator(app, pluginId)` returns `tr(key, english, params?)`, which resolves `plugin.<pluginId>.<key>` and interpolates the English fallback itself when the host has no `translate`. A key starting with `@` is absolute, for reusing a host key (`tr("@common.cancel", "Cancel")`). `app` may be a getter, for plugins that keep the API in a module-level variable.
- `pluginDisplayTitle(app, pluginId, name)` returns a panel-title getter that reads `toolbar.plugin.<pluginId>`, the plugin's name as the Plugins menu shows it, so the dock header and the menu entry stay in the same language.

Their strings live in GeoLibre's bundled catalogs (`apps/geolibre-desktop/src/i18n/locales/*.json`) rather than in `registerTranslations`, and the catalog test requires every locale to carry them (see `docs/i18n.md`).

## Reading S3 objects

`app.resolveReadableUrl(url)` turns a data URL into one a plain HTTP reader can read, the same way GeoLibre's own layers do. A plugin that reads files from S3 (an index and the files it lists, images, tiles) calls it for each URL and hands the result to `fetch`, an `<img>`, or a loader:

- An `s3://` (or S3 HTTPS) URL in a bucket a configured **S3 connection** (Settings → Cloud storage) covers resolves to a **presigned** HTTPS URL. On the desktop a connection can use an AWS profile (including SSO), the environment, or an instance role; in the browser only access keys.
- Any other `s3://` URL resolves to its public HTTPS object URL (anonymous read). An `s3://` URL with an invalid bucket name is returned unchanged; one whose key has a `.` or `..` segment rejects, since no URL can address it.
- Every other URL is returned unchanged (surrounding whitespace is trimmed), so a plugin can call it for every URL it reads.

It takes an optional `AbortSignal` as its second argument and rejects once that signal aborts.

```typescript
const resolve = (url: string) => app.resolveReadableUrl?.(url) ?? Promise.resolve(url);

const indexUrl = "s3://my-bucket/datasets/a/index.json"; // chosen by the user
const index = await (await fetch(await resolve(indexUrl))).json();
// Resolve each file against the s3:// URL when you read it.
const image = document.createElement("img");
// The preview sits beside the index, so append its name to the index's folder.
image.src = await resolve(indexUrl.slice(0, indexUrl.lastIndexOf("/") + 1) + index.preview);
```

The snippet appends the file name as written. An `s3://` URL takes its key literally, so a space or a `%` needs no encoding, but a `?` or `#` ends the key there. For a key that contains either, pass the object's S3 HTTPS URL with the key percent-encoded instead (`https://my-bucket.s3.amazonaws.com/datasets/a/a%23b.png` for the key `datasets/a/a#b.png`). Check names with `..` or a leading `/` before appending them.

- **Secrets never reach the plugin**, only signed URLs. A signed URL does carry the access key ID, and with temporary credentials the session token, but never the secret key. It is still a read capability: a plugin can ask for any object in a bucket a connection covers, not only the ones the user picked, so install only plugins you trust with that data (plugins run with the app's full trust, as everywhere else in this API).
- **Signed URLs expire** within 12 hours (sooner with temporary credentials); a connection set to anonymous access returns a plain, non-expiring public URL. Resolve again when you need a URL instead of storing it, and save the `s3://` URL, never a signed one, in project state.
- It rejects when the bucket is covered but its credentials cannot be resolved (an expired SSO session, for example). Show the message; the user fixes the connection in Settings.
- The bucket's CORS rules still apply to `fetch` in the webview. On the desktop, `app.fetchArrayBuffer(signedUrl)` tries the native HTTP client first, which CORS does not restrict; it falls back to the webview (where CORS applies) for 401/403 responses and for hosts the native client cannot reach. `<img>` elements need no CORS.

## Saving credentials

A plugin that needs to remember a token or API key should use `app.credentials` instead of writing its own `localStorage` key. On the desktop app the values live in the OS credential store (macOS Keychain, Windows Credential Manager, Linux Secret Service); on the web build, the Jupyter embed and mobile they live in `localStorage`.

```typescript
const apiKey = app.credentials?.get("api-key") ?? ""; // "" when nothing is saved
const persisted = app.credentials?.set("api-key", value); // "" deletes
const where = app.credentials?.location(); // "keychain" | "browser", for UI copy
```

- **Names** are 1-64 characters of letters, digits, `_` and `-`; anything else throws a `TypeError`.
- **Scoping:** the host adds your plugin id, so the value is stored as `plugin.<your-id>.<name>`. You never pass the id.
- **Reads are synchronous.** The desktop app loads every saved value at startup, before any plugin runs.
- **`set` returns `true`** when the value is persisted and `false` when it lasts only for this session (a failed `localStorage` write, or an unavailable keychain on desktop). Desktop keychain write failures also raise the app's credential-storage warning, so you do not need your own.
- **This is storage, not isolation.** Plugins run as trusted code in the app window, so a plugin can still read another plugin's values from memory or by wrapping `fetch`. The id prefix keeps well-behaved plugins apart; it is not a security boundary.
- **The desktop credential store cannot be read from a plugin.** The app reads every saved credential in one native call during startup, before any external plugin loads, and the store then refuses further reads until the window reloads (the loader also closes reads before importing a plugin, in case that read never ran). A plugin calling the store's Tauri command directly gets an error instead of the saved tokens. This narrows what a plugin can reach; it does not isolate plugins. Values the app has already loaded into memory (Settings tokens, other plugins' `app.credentials` values) remain reachable from the shared JavaScript realm, writes to the store are not restricted, and on the web, Jupyter and mobile builds the values sit in `localStorage`. Install only plugins you trust.
- **Never put secrets in `getProjectState`.** Plugin settings are saved in project files and shared or exported with them.
- **Built-in plugins use it too.** The Hugging Face, Mapillary and God's Eye View tokens moved from their own `localStorage` keys to `app.credentials`; the host migrates an existing plaintext value on first launch and removes it only after the new write succeeds.

## Signing in with OAuth

A plugin that signs users in to a service with OAuth 2.0 (authorization code with PKCE) can let GeoLibre run the browser round trip. `app.authorizeInPopup` sends the user to the provider's authorization page and resolves with the code from the redirect: on the web it opens a popup that comes back through the app's `oauth-callback.html`, and on the desktop it opens the system browser and receives the app's custom-scheme callback. The plugin builds the authorization URL, keeps the PKCE verifier, and exchanges the code for tokens itself, so no client secret or token passes through the host.

```typescript
const redirectUri = app.getOAuthRedirectUri?.(); // register this with the provider
const state = crypto.randomUUID();
const verifier = createCodeVerifier(); // your PKCE helpers
const authorizationUrl = new URL(`${server}/o/authorize/`);
authorizationUrl.search = new URLSearchParams({
  response_type: "code",
  client_id: clientId,
  redirect_uri: redirectUri,
  state,
  code_challenge: await createCodeChallenge(verifier), // compute before the click
  code_challenge_method: "S256",
}).toString();

signInButton.onclick = async () => {
  const code = await app.authorizeInPopup?.(authorizationUrl.toString()); // no await before this
  const tokens = await exchangeCode(code, verifier, redirectUri); // POST to the token endpoint
  app.credentials?.set("refresh-token", tokens.refresh_token);
};
```

- **Call it from a click handler, before any `await`.** Browsers only allow a popup opened as part of a user gesture, so build the URL (including the PKCE challenge) ahead of time.
- **The request must carry `state` and the app's redirect URI.** `redirect_uri` must equal `app.getOAuthRedirectUri()`, which is the callback page on the web (it follows the site's base path) and `org.geolibre.desktop:/oauth/callback` on the desktop; register both with the provider if the plugin runs in both. A callback is accepted only from that popup, at the app's origin, with the request's `state`.
- **Providers that send `iss`.** Pass `{ issuer }` (for example the issuer a Keycloak realm publishes) and the callback must carry an `iss` that equals it exactly (RFC 9207), otherwise the call rejects with `invalid-callback`; without `issuer`, a callback that carries any `iss` is refused.
- **Failures** reject with an error whose `reason` is `invalid-request` (no `state`, another redirect URI, not an HTTP(S) URL, an `issuer` that is not an HTTP(S) URL, or a `timeoutMs` that isn't a positive number of milliseconds up to 2,147,483,647), `popup-blocked`, `already-pending`, `access-denied`, `invalid-callback`, `cancelled` (the popup was closed), `timeout` (five minutes by default; pass `{ timeoutMs }`), `restart-required` (the desktop callback receiver is not running), or `launch-failed` (the desktop app could not open the system browser).
- **One plugin sign-in at a time.** A second call while one is in progress rejects with `already-pending` and leaves the first alone. On the desktop the deep-link receiver is shared with the app's own sign-ins, so those wait for each other too; on the web, the app's ArcGIS sign-in uses its own popup and can run alongside a plugin's.
- **The token request is the plugin's.** Use `app.nativeFetch` on the desktop if the token endpoint does not allow cross-origin requests, and keep refresh tokens in `app.credentials`.

## Signing in with a session cookie

A service that signs users in with a session cookie does not work from the desktop app's webview. The page runs at `tauri://localhost`, so a cookie the service sets is third-party, and WebKit (macOS, Linux) drops it: the login request returns 200 and the next request returns 401. On the desktop, `app.nativeFetch` sends requests through the app's native HTTP client instead. It has the `fetch` signature, takes any method and body, is not subject to CORS, and keeps cookies in a jar that lasts the app session.

```typescript
const http = app.nativeFetch ?? fetch; // undefined in the browser and Jupyter builds
await http(`${server}/api/v1/auth/access-token`, {
  method: "POST",
  body: new URLSearchParams({ username: email, password }),
});
const user = await (await http(`${server}/api/v1/users/current`)).json(); // sends the cookie
```

- **Cookies stay native.** Set-Cookie headers are not exposed to JavaScript, and `credentials` has no effect: every request sends whatever the jar holds for that host.
- **One jar for the session.** It is shared by every plugin and cleared when the app restarts, so a plugin should be ready to sign in again.
- **Limits:** request and response bodies up to 64 MiB, a 120 second timeout, and no link-local or cloud-metadata addresses. `AbortSignal` cancels the native request.

### Expected responses

Diagnostics records a request that fails, or answers with a 4xx or 5xx status, as an error, and users see those errors. Some protocols use error statuses for normal answers: an OAuth device sign-in polls the token endpoint, which answers `400 authorization_pending` until the user approves ([RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628#section-3.5)). Mark such requests with a client-only header, and Diagnostics records them as info:

```typescript
const http = app.nativeFetch ?? fetch;
await http(`${server}/o/token/`, {
  method: "POST",
  headers: { "x-geolibre-expected-status": "400" }, // comma-separated statuses
  body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code, client_id }),
});
```

- **`x-geolibre-expected-status`** lists the statuses that are expected; any other failure is still an error.
- **`x-geolibre-optional-resource`** (any value) marks the whole request as optional, so any failure, including a network error, is recorded as info.
- **Neither reaches the server.** Both `app.nativeFetch` and the browser's `fetch` in GeoLibre remove them before sending, so they don't need to be allowed by the server's CORS settings.

## Floating panels

A floating panel is a draggable, closeable card the host overlays on the map, opening at the corner named by `position` (top-left by default). Unlike a dockable right panel (one active panel docked at a fixed position), several floating panels can be open at once and they do not shrink the map. The render contract is the same plain-DOM `render(container)` as right panels.

```typescript
const unregister = app.registerFloatingPanel?.({
  id: "my-qa",
  title: "Data QA",
  defaultWidth: 300,
  render(container) {
    container.textContent =
      "Rendered by the plugin via registerFloatingPanel().";
    return () => {
      // optional cleanup, run on close/unregister
    };
  },
});

app.openFloatingPanel?.("my-qa"); // open (or bring to front)
app.closeFloatingPanel?.("my-qa"); // close
app.getOpenFloatingPanels?.(); // -> string[] of open ids, stacking order
```

Use a right panel for a primary, persistent workspace and a floating panel for an ancillary tool or dashboard the user positions over the map. As with the other surfaces, call these methods with optional chaining since they are typed optional.

## External plugins

Use the [GeoLibre plugin template](https://github.com/opengeos/geolibre-plugin-template) as the recommended starting point for external plugin development. The template includes a MapLibre control wrapper, a `plugin.json` manifest, a GeoLibre plugin entry point, and a `package:geolibre` script that builds the zip layout GeoLibre Desktop expects.

GeoLibre Desktop loads external plugins from the app data `plugins/` directory
at startup. External plugins are trusted code; whether they load is also
controlled by the client-side [deployment plugin policy](deployment-policy.md#plugin-precedence).
The policy is bypassable and provides neither signing nor sandboxing. External
plugins can be installed as:

- A `.zip` file with a root `plugin.json`.
- An unpacked directory with a root `plugin.json`.
- A HTTPS `plugin.json` manifest URL.

The fastest way to install a `.zip` is **Manage Plugins > Settings > Install from file**: pick a packaged plugin archive and GeoLibre validates it (parsing `plugin.json`, enforcing the manifest rules, and checking the entry/style are present and within the size limit) before installing it. The plugin loads immediately and persists; reinstalling the same id replaces the previous copy and reloads the updated version. Persistence differs by build:

- **Desktop** copies the archive into the app data `plugins/` directory as `<plugin-id>.zip`, where the startup scan re-loads it.
- **Web** unpacks the archive in the browser and stores the bundle in IndexedDB, replaying it on the next visit. Web-installed plugins are listed under **Install from file** with an uninstall control (the desktop copies live on disk and are managed there).

The Plugins settings section can also add local development directories outside the app data folder. Each configured directory can contain plugin zips, unpacked plugin bundle folders, or be a single unpacked plugin bundle itself. Configured development directories are scanned before the app data `plugins/` directory, so a development copy can override an installed external plugin with the same ID. Built-in plugins still take precedence over all external plugins.

For the web app, use manifest URLs or **Install from file** (above). Manifest URLs: GeoLibre fetches the manifest, resolves `entry` and `style` relative to the manifest URL, then loads the bundled ESM entry. Browser loading requires HTTPS except for `localhost` and depends on the host allowing CORS. Install-from-file unpacks the uploaded zip in the browser (no network or CORS) and persists it in IndexedDB. Both paths execute the bundled ESM entry the same way (a `blob:` `import()`, allowed by the web build's `script-src`), so external plugins remain trusted code regardless of how they were installed.

### Bundled plugins (baked into the build)

To ship an external plugin as part of GeoLibre — loaded automatically, with no Settings entry and no manifest URL — drop its built bundle into the Vite public directory, one folder per plugin id:

```text
apps/geolibre-desktop/public/plugins/example-plugin/
  plugin.json
  dist/index.js
  dist/style.css
```

This is the **same content a manifest URL would serve**. A drop-in is all that is required — no source edits per plugin. The `bundledPlugins()` Vite plugin (`apps/geolibre-desktop/vite-plugins/bundled-plugins.ts`) scans `public/plugins/` at build and dev-server start, exposes the discovered manifest paths through the `virtual:bundled-plugins` module, and `usePlugins.ts` loads them through the normal external-plugin path (fetch → blob import → register). Discovery happens at build time, so restart the dev server or rebuild after adding, updating, or removing a plugin folder.

The same folder serves **both** the web and desktop builds: the desktop app
bundles the identical frontend (`frontendDist` in `tauri.conf.json`) and serves
it from `tauri://localhost`, which is same-origin and allowed by the desktop
CSP (`connect-src 'self'`, `script-src ... blob:`). Bundled manifest URLs are
injected at load time rather than stored in Settings. Bundled plugins are
eligible to load without being listed in `allowed` or permitting sideload, but
an id in `blocked` still prevents loading. They are deduplicated by plugin id
against any user/project plugin of the same id.

Private plugins should be git-ignored under `public/plugins/` (see that folder's `.gitignore`) and copied in at build/deploy time (for example in CI before `npm run build`, or by a plugin repo's own install script) so their code stays out of GeoLibre's history. The discovery code is generic and committed; only the plugin payload is excluded.

A bundled drop-in's `plugin.json` may additionally set `"activeByDefault": true`
to activate the plugin on startup. Saved plugin state still wins: a loaded
project or persisted state carrying `activePluginIds` overrides the default.
The flag is honored **only** for bundled drop-ins; it does not bypass a blocked
plugin policy.

If instead you want a plugin compiled into the main JS bundle (no `plugin.json`, no fetch), register it as a built-in plugin (see [Add a built-in plugin](#add-a-built-in-plugin-in-this-repository)).

```json
{
  "id": "example-plugin",
  "name": "Example Plugin",
  "version": "0.1.0",
  "entry": "dist/index.js",
  "pluginApiVersion": "^1.0.0",
  "description": "Optional short description",
  "style": "dist/style.css",
  "engines": ["maplibre", "cesium"],
  "assistant": { "description": "Search the example catalogue and add its layers." }
}
```

The `entry` file must export a `GeoLibrePlugin` as either the default export or a named `plugin` export. The exported plugin `id`, `name`, and `version` must match `plugin.json`. If both `plugin.json` and the exported plugin declare `pluginApiVersion`, they must match; otherwise `plugin.json`'s value is copied onto the loaded plugin. The optional `pluginApiVersion` field declares the plugin API version or SemVer range the plugin supports (for example `"^1.0.0"` or `">=1.0.0 <2.0.0"`), separate from the marketplace's `minGeoLibreVersion` application version check. Before loading or activating the plugin, GeoLibre compares `pluginApiVersion` against the host's `PLUGIN_API_VERSION` and refuses incompatible plugins with an error naming the plugin, its declared API version or range, and the host's plugin API version. See [API versioning and deprecation policy](#api-versioning-and-deprecation-policy) for details. The entry must be a self-contained `.js` or `.mjs` bundle because relative module imports inside the zip are not resolved by this first loader. The optional `engines` array declares which of GeoLibre's four map renderers the plugin supports (`"maplibre" | "mapbox" | "cesium" | "arcgis"`, defaulting to `["maplibre"]`). Plugins supporting the native globe add `"cesium"`: either with a globe-native branch, or by staying on the store and the Style Spec surface the globe's control host records (see "Plugin controls" in [the Cesium renderer](cesium-renderer.md)); plugins that stay on the Style Spec surface can add `"mapbox"` (see [Supporting the Mapbox renderer](#supporting-the-mapbox-renderer)); and plugins with an ArcGIS-native adapter can add `"arcgis"` (see the [ArcGIS renderer](arcgis-renderer.md)). The host suspends a plugin when the selected engine is not in this list and restores it when a compatible engine becomes active.

External plugin entries are executed with `import(URL.createObjectURL(...))`, which is why the desktop CSP in `tauri.conf.json` includes `blob:` in `script-src`. Removing `blob:` from `script-src` breaks external plugin loading. Combined with `'unsafe-eval'`, this means code that can create a blob URL can execute scripts, which is acceptable because external plugins are trusted local files installed by the user.

Because plugins run as trusted code in the host document, they can read `window.__GEOLIBRE_RUNTIME_ENV__`, the runtime environment map. On the desktop app this map includes the AI Assistant's [OS-environment keys](user-guide/ai-assistant.md#reading-keys-from-your-system-environment-desktop) (the allowlisted provider variables read from the user's shell), not only the values typed into Settings → Environment Variables. Treat any credential reachable through the app's environment as visible to installed plugins, and only install plugins you trust.

Plugin project settings are treated as sensitive at the project egress
boundary. GeoLibre keeps them in a trusted local save only when the user
explicitly chooses to retain credentials, and removes the entire
`plugins.settings` object from shares, standalone HTML exports, embed
snapshots, and collaboration snapshots. The exception is state a plugin's
registry entry declares publishable (see `publishableSettings` under [Plugin
marketplace](#plugin-marketplace)), which is kept and still scrubbed for credentials. Store portable, non-secret identifiers
such as broker references in layer source or metadata instead when recipients
need them.

Manifest paths must be relative zip paths with forward slashes, no leading slash, no backslashes, and no `..` segments. External plugins cannot set `activeByDefault` on the exported plugin object, and the manifest-level flag is honored only for bundled drop-ins (see "Bundled plugins" above); saved project state can still reactivate an external plugin by ID after the zip is loaded.

The optional `capabilities` field accepts an array of self-declared capability labels (`"network"`, `"filesystem"`, `"sidecar"`, `"mapWrite"`, `"ui"`). Manage Plugins surfaces them as advisory badges on installed archive plugins; they are informational and are not enforced at runtime.

The optional `style` CSS is injected globally into the host document, not scoped to the plugin. Plugin authors are responsible for scoping their selectors (for example with a plugin-specific class prefix) so broad rules do not restyle the rest of the app. Injected CSS can also issue network requests through `url()` references and `@import`, so a plugin stylesheet can load external fonts, images, or additional sheets; treat plugin CSS with the same trust expectations as plugin code.

When using the template, update `geolibre-plugin/plugin.json` and `src/geolibre.ts` together so `id`, `name`, and `version` stay in sync. Run `npm run package:geolibre`, then either copy the generated zip into the desktop app data `plugins/` directory, add the template's `geolibre-plugin/` directory in Settings > Plugins for local development, or host the `geolibre-plugin/` directory and add its `plugin.json` URL.

### Plugin marketplace

The Settings menu's **Manage Plugins** entry opens a standalone dialog (modeled on QGIS's plugin manager) with **All**, **Installed**, **Not installed**, **Upgradeable**, and **Settings** sections. The first four list curated registry plugins so users can install, update, and uninstall them without hand-entering manifest URLs; the Settings section installs a plugin from a local `.zip` and manages additional local plugin directories and manual manifest URLs. Actions apply immediately (install/uninstall/update are live; uninstall asks for confirmation). It is a thin layer over the manifest-URL loader above: installing an entry records its manifest URL in the plugin manifest URL list, and the existing loader fetches and registers it. It introduces no new trust path.

The registry is JSON, fetched from the primary policy's `plugins.registryUrl`,
then the legacy `VITE_GEOLIBRE_PLUGIN_REGISTRY_URL` setting, or by default the
hosted registry at `https://plugins.geolibre.app/plugin-registry.json` (the
[opengeos/geolibre-plugins](https://github.com/opengeos/geolibre-plugins) repo,
published to GitHub Pages with CORS enabled). It is an array, or an object with
a `plugins` array, of entries:

```json
{
  "version": 1,
  "plugins": [
    {
      "id": "example-plugin",
      "name": "Example Plugin",
      "version": "1.0.0",
      "description": "Optional short description",
      "author": "Example Author",
      "homepage": "https://github.com/example/example-plugin",
      "manifestUrl": "https://example.com/example-plugin/plugin.json",
      "categories": ["Example"],
      "minGeoLibreVersion": "1.0.0",
      "pluginApiVersion": "^1.0.0",
      "publishableSettings": ["search"],
      "bundleSha256": "3f5c…(64 hex characters)"
    }
  ]
}
```

`id`, `name`, `version`, and `manifestUrl` are required; the rest are optional. A relative `manifestUrl` is resolved against the registry location, so a plugin hosted alongside the registry (e.g. `sample/plugin.json`) can be listed with a relative path. `minGeoLibreVersion` gates installation against the running GeoLibre application version, while `pluginApiVersion` gates installation, updates, and activation independently against the host plugin API version (`PLUGIN_API_VERSION`). Both checks must pass when both fields are declared. `publishableSettings` is optional and lets a plugin's project state (`getProjectState()`) survive "Strip credentials" and shared or exported projects. By default an external plugin's whole state is dropped there and counted as credential-bearing, because it can hold anything. List the top-level state keys that are safe to publish (`["search", "filters"]`), or use `true` to keep the whole state. The declaration is reviewed with the registry entry and is never read from a project file. What is kept is still scrubbed for credential-named fields and credentialed URLs, and a registry entry cannot widen a built-in plugin's list. Keep secrets out of those keys; use `app.credentials` for them.

`bundleSha256` is optional: the lowercase hex SHA-256 of the published bundle, computed the way `computePluginBundleHash` in `plugin-integrity.ts` does (SHA-256 of the entry, SHA-256 of the style or of an empty string, then SHA-256 of the two digests). The hosted registry generates it for every plugin it serves. When an entry has one, installing it from the marketplace or a `?plugin=` deep link pins that hash before the URL is installed, so the first load checks the downloaded code against the reviewed hash instead of trusting whatever the URL serves first; a mismatch is held back like any changed bundle. The Update action likewise refuses a download that doesn't match, before evaluating it. An entry without `bundleSha256` keeps the trust-on-first-use pin.

The registry's maintainers can also pull plugins through `blocklist.json`, published next to the registry (`https://plugins.geolibre.app/blocklist.json` for the hosted one, or `blocklist.json` beside a configured `registryUrl`). GeoLibre fetches it once per session before loading external plugins and caches it for offline starts. An entry with only an `id` blocks every version of that plugin from every external source (registry, manifest URL, zip, plugin directory): installing and loading are refused through the same policy gate as deployment-policy `blocked`, with the entry's `reason` shown. An entry that also has a `bundleSha256` blocks just that bundle, from every external source: a URL plugin, zip archive or plugin directory with exactly that code isn't loaded or installed, and an Update to it is refused, all before the code runs. Bundled drop-ins are never blocked. If the blocklist can't be fetched (or returns 404 after a list was cached), the cached copy applies; a registry that has never published one blocks nothing.

Curate the registry and host plugin bundles in the [opengeos/geolibre-plugins](https://github.com/opengeos/geolibre-plugins) repo, which ships a `sample/` template.

Externally loaded plugins (registry installs, zips, manifest URLs, and bundled drop-ins) are listed together in a **Plugins → Installed** submenu at the bottom of the Plugins menu, sorted alphabetically by display name, rather than mixed into the built-in entries. The submenu appears only when at least one external plugin is loaded and ends with a **Manage Plugins…** shortcut. A plugin that also registers its own top-level menu (see [Toolbar menus](#toolbar-menus)) keeps its Installed entry too.

Uninstalling prompts for confirmation, then unregisters the plugin at runtime (deactivating any active map control) so the Plugins menu updates without a reload. When a registry entry advertises a newer `version` than the loaded plugin, the marketplace shows an Update action that re-fetches the manifest URL and re-registers the published version in place; the new version is fetched and validated before the old one is removed, so a failed update leaves the installed plugin intact.

### API versioning and deprecation policy

GeoLibre versions its plugin API contract independently from the GeoLibre application version. The host exports the canonical SemVer constant `PLUGIN_API_VERSION` (currently `"1.2.0"`; 1.2.0 added `registerProcessingProvider` and `fetchSidecar`) from `@geolibre/plugins` and `@geolibre/plugins/runtime`, and exposes it to plugins at runtime via `app.getPluginApiVersion?.()`.

#### Why plugin API versioning is separate from `minGeoLibreVersion`

- `minGeoLibreVersion` sets a minimum GeoLibre application release (for example when a plugin relies on an app-level renderer improvement or bug fix).
- `pluginApiVersion` declares which plugin API contract version or SemVer range the plugin supports (for example `"^1.0.0"` or `">=1.0.0 <2.0.0"`).
- Application releases frequently add UI or processing features without breaking plugins, while a future breaking plugin API change cannot be inferred reliably from a minimum app version alone.
- Both fields are evaluated independently. When both are declared, both must be satisfied. Omitting `pluginApiVersion` remains allowed for backwards compatibility with legacy plugins, though external plugins are strongly encouraged to declare it.

#### Supported `pluginApiVersion` range syntax

`pluginApiVersion` accepts a trimmed SemVer 2.0.0 version or range (up to 128 characters):

- Exact version: `"1.0.0"`, `"=1.0.0"`
- Caret range (recommended): `"^1.0.0"` (compatible within the same major version, `>=1.0.0 <2.0.0`)
- Tilde range: `"~1.2.0"` (patch updates within a minor version, `>=1.2.0 <1.3.0`)
- Comparators and space-separated AND sets: `">=1.0.0 <2.0.0"`
- Wildcards and partial versions: `"1.x"`, `"1.2.*"`, `"*"`
- Hyphen ranges: `"1.0.0 - 1.5.0"`
- OR ranges: `"^1.0.0 || ^2.0.0"`

Malformed declarations are rejected during manifest validation and flagged in the plugin marketplace.

#### Compatibility enforcement

GeoLibre checks `pluginApiVersion` against the host `PLUGIN_API_VERSION` at three points:

1. **Marketplace and `?plugin=` deep links:** incompatible registry entries are flagged in Manage Plugins (with Install and Update disabled) and skipped in `?plugin=` links, naming the plugin, its declared API version or range, and the host plugin API version.
2. **External plugin installation and loading:** `.zip` archive installs, manifest URL loads, directory scans, and in-place updates verify `pluginApiVersion` before evaluating plugin code or spawning a sandboxed worker/iframe.
3. **Before activation:** `PluginManager.activate()` and project-state restore compare `plugin.pluginApiVersion` against `app.getPluginApiVersion?.() ?? PLUGIN_API_VERSION` before invoking `plugin.activate(app)`. Incompatible plugins are never activated and fail with `PluginApiIncompatibleError` (a localized error naming the plugin, its declared API version or range, and the host plugin API version).

#### Semantic versioning guarantees

`PLUGIN_API_VERSION` follows SemVer 2.0.0:

- **Major (`X.0.0`):** Breaking changes to `GeoLibreAppAPI`, `GeoLibrePlugin`, manifest semantics, or sandbox RPC contracts (such as removing deprecated members, changing required parameter or return types, or altering lifecycle invariants).
- **Minor (`1.X.0`):** Backwards-compatible additions (new optional methods on `GeoLibreAppAPI`, new optional manifest fields, or new optional hooks). Plugins declaring `"^1.0.0"` keep running unchanged; plugins that rely on an API added in `1.2.0` should declare `"^1.2.0"` (or feature-detect optional methods on older hosts).
- **Patch (`1.0.X`):** Backwards-compatible bug fixes and documentation or behavioral clarifications that preserve the public contract.

#### Deprecation policy

1. **Notice before removal:** Any public plugin API member or manifest field scheduled for removal or an incompatible change is marked `@deprecated` in `packages/plugins/src/types.ts` and documented in `docs/plugin-api.md` together with its replacement.
2. **Deprecation window:** Deprecated members remain functional for the remainder of the current major `PLUGIN_API_VERSION` series, spanning at least one minor API release and a minimum of 6 months before removal.
3. **Removal only on major bumps:** Deprecated members are removed only when incrementing the major component of `PLUGIN_API_VERSION` (for example `1.x` to `2.0.0`). On a major bump, plugins declaring `"^1.0.0"` are refused cleanly before activation with an explicit compatibility error rather than failing mid-execution.
4. **No automated migration:** GeoLibre does not automatically rewrite or migrate external plugin code across major API versions; plugin authors update their plugins and `pluginApiVersion` declarations when targeting a new major plugin API release.

## Assistant tools

Plugins can expose the same action to their panel and the AI Assistant. External
plugins can use `app.registerAssistantToolSpec` with a plain JSON Schema and a
callback, without importing or bundling `@strands-agents/sdk` or zod:

```js
let disposeTool;

export default {
  id: "city-loader",
  name: "City loader",
  version: "1.0.0",
  activate(app) {
    // Share this function with the panel's Add button.
    async function addCities(input, context) {
      if (
        !input ||
        typeof input !== "object" ||
        typeof input.name !== "string"
      ) {
        throw new Error("name must be a string");
      }
      const response = await fetch(
        "https://raw.githubusercontent.com/opengeos/leafmap/master/examples/data/us_cities.geojson",
        { signal: context?.signal }
      );
      if (!response.ok) throw new Error(`Download failed: ${response.status}`);
      const data = await response.json();
      const layerId = app.addGeoJsonLayer(input.name, data);
      return { layerId, featureCount: data.features.length };
    }
    disposeTool = app.registerAssistantToolSpec?.({
      name: "add_cities",
      description: "Add US cities to the map as a GeoJSON layer",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      },
      callback: addCities,
    });
  },
  deactivate() {
    disposeTool?.();
    disposeTool = undefined;
  },
};
```

**JSON Schema input is not automatically validated.** The callback must validate
model-supplied input before performing an action. Return JSON-serializable data
or a promise of it; a callback returning `undefined` produces `null`. Thrown
errors become assistant tool error results. Omitting `inputSchema` describes an
empty object with no additional properties.

**Honour Stop with `context.signal`.** The callback's second argument is
`{ signal }`, an `AbortSignal` that aborts when the user stops the assistant.
The assistant cannot interrupt a tool that is already running, so a tool that
waits on the network should pass `signal` to `fetch` (or check `signal.aborted`
between steps); otherwise the assistant stays busy until the tool finishes.
Older hosts call the callback without a second argument, so read it as
`context?.signal`.

Built-in plugins that already import the SDK can instead call
`app.registerAssistantTool(tool({ name, description, inputSchema, callback }))`,
using the SDK's `tool()` factory with a zod schema for automatic validation. Both
entry points use one registry and return an unregister function. External
plugins should feature-detect these optional methods for older hosts.

The host injects the plugin owner, ignoring any owner argument supplied by a
plugin. Model-facing names are `plugin_<owner-length>_<plugin-id>_<tool-name>`.
Names and plugin IDs use letters, digits, underscores, or hyphens, and the full
name must fit within 64 characters. Names that differ only in case or
underscore/hyphen spelling are rejected if they collide. Registering the same
name for the same owner replaces it; an older disposer cannot remove the
replacement. Tools are removed on deactivation, failed activation, and plugin
removal, and stale asynchronous registrations after teardown are ignored.

Register from `activate` (or from the app it hands you, including
asynchronously). A tool lives for exactly one activation, so the app passed to
the other lifecycle callbacks — `applyProjectState`, `setMapControlPosition`,
`handleUrlParameters`, `deactivate` — omits both methods: those run for inactive
plugins, whose registrations no cleanup path would reach.

The assistant refreshes its tools before the next prompt while retaining its
conversation history. Plugin callbacks execute plugin-authored code, like a
panel button; they should use the app API to update layers and other app state.

### Letting the assistant turn your plugin on

Tools exist only while the plugin is on, so on their own the assistant cannot
tell that an installed plugin which is off could serve a request. Declare
`assistant` to fix that: set it in `plugin.json` (it is copied onto the exported
plugin when the plugin does not set its own) or on the plugin object.

```json
"assistant": { "description": "Search the example catalogue and add its layers." }
```

`description` is required, at most 300 characters, and should say in one
sentence what the plugin's tools do and which data they cover: it is all the
model sees while the plugin is off. While at least one installed plugin with
this declaration is off (and supported by the current renderer, and not hidden
by the UI profile), the assistant gets a host tool, `activate_plugin`, whose
description lists each such plugin by id, name and description. Calling it turns
the plugin on exactly as the Plugins menu does: the same activation, recorded in
the project's plugin state, and your `activate` may open your panel as usual.
The tools the plugin registers during activation are added to the running
agent, so the model calls them in the same turn. That includes tools registered
from a deferred mount, in one step or several: the host waits until no new tool
has appeared for 250 ms, and never more than 3 seconds in total. A plugin that
registers nothing holds the turn for the full 3 seconds, so register promptly. The tool result lists them and repeats your
`registerAssistantGuidance` text, which reaches the system prompt from the next
message on.

The declaration does not register anything by itself: keep registering your
tools from `activate`. A plugin that declares `assistant` but registers no tools
is turned on and reports an empty tool list.

### Progressive tool disclosure

While active plugins register at most 12 tools in total, every plugin tool is
sent to the model in full on every request. Past that, the assistant stops
sending plugin tool schemas up front, so the tool list does not grow with every
installed plugin. The system prompt instead lists each plugin tool under a
`Plugin tools:` heading, grouped by plugin, with its name and a one-line summary
(the first sentence of the first line of its `description`, capped at 160
characters). The model loads the tools it needs with the host tool
`load_plugin_tools`, passing exact tool names or a plugin id to load all of that
plugin's tools. Loaded tools become callable in the same turn and stay loaded
for the rest of the conversation. GeoLibre's own tools are always sent.

Because the summary is all the model sees before it loads a tool, **open each
`description` with a sentence that says what the tool does and which data it
covers**, so tools with the same shape in different plugins or domains (for
example `query_*_database`) can be told apart without their schemas. Guidance
registered with `registerAssistantGuidance` is still sent in full and can name
your tools; the model loads them before calling them.

### Assistant guidance

A tool's description is read only after the model has already decided which
tool to call; that decision is driven by the system prompt. When a plugin's
tools need rules about _when_ to use them (for example, "call
`get_pm25_ranking` directly, never as a table function inside `run_sql`"),
register that text as guidance and the host appends it to the assistant's
system prompt:

```js
let disposeGuidance;

export default {
  id: "air-quality",
  name: "Air quality",
  version: "1.0.0",
  activate(app) {
    // ...register tools as above...
    disposeGuidance = app.registerAssistantGuidance?.(
      [
        "For PM2.5 questions, call plugin_11_air-quality_get_pm25_ranking directly",
        "with its own arguments. Never wrap it in run_sql or use it as a FROM clause;",
        "it is not a SQL table function.",
      ].join(" ")
    );
  },
  deactivate() {
    disposeGuidance?.();
    disposeGuidance = undefined;
  },
};
```

Guidance is appended under a `Plugin guidance:` heading after GeoLibre's own
prompt, in registration order, each block labelled `[plugin <id>]` with the
plugin that registered it, and never replaces or edits the host text. The
heading tells the model the text only governs when and how to call the plugin's
own tools and that the host guidelines still apply. The text itself is not
filtered: like plugin code, it is trusted once the plugin is loaded, so only
install plugins you trust. It must be a non-empty string of at most 4000 characters; identical text from the
same plugin replaces the earlier registration instead of repeating it. Like
tools, guidance is activation-only: the host injects the plugin owner, ignores
any owner argument a plugin supplies, removes the text on deactivation, failed
activation, and plugin removal, and the app handed to the other lifecycle
callbacks omits the method. The assistant recomposes its system prompt together
with its tools before the next prompt, keeping the conversation history.
Feature-detect the method for older hosts.

## Map renderers

The host exposes `app.getMapRenderer()` to read the current primary renderer.
Engine declarations are enforced by the plugin manager for activation, URL
parameters, project restoration, and delayed control registration, as well as
by the Plugins menu and command palette. Renderer changes suspend unsupported
plugins and retain their saved settings and activation for the return trip.
Compatible plugins remount their controls on the replacement renderer.

### Reading the map CRS

A MapLibre map can be drawn in a CRS other than Web Mercator (**Settings → Map →
Map coordinate reference system**, see [Other coordinate reference
systems](maplibre-renderer.md#other-coordinate-reference-systems)).
`app.getMapCrs()` returns which one, or `null` on the default Web Mercator map
or globe and on the other renderers:

- `id` is the `preferences.map.mapCrs` value, a preset id or `"EPSG:<code>"`.
- `code` is the authority code the map is registered under.
- `wmsSrs` is set only when servers are asked for a different label than
  `code` (the planetary presets, whose IAU codes servers do not read).

On such a map the host asks WMS and ArcGIS `export` layers for each tile's box
in `wmsSrs ?? code`, and does not draw XYZ, vector tile or MBTiles layers. So
match a WMS server's capabilities against `wmsSrs ?? code` before adding a
layer: one that lists it lines up even when it lacks EPSG:3857, and one that
does not stays blank. A plugin's own tiles and deck.gl overlays are not adapted,
so switch them off or warn the user while the value is non-null.

`app.onMapCrsChange(listener)` calls back when the value changes: the user picks
another CRS or leaves one, or switches renderer. It does not call back
immediately, and the value moves only once a newly picked CRS has resolved (an
EPSG code loads the EPSG tables first).
Switching CRS rebuilds the style, which drops the sources and layers a plugin
added to the map itself; re-add them on the map's next `style.load`. Unsubscribe
in `deactivate`:

```ts
const describe = (crs: { code: string; wmsSrs?: string } | null) =>
  crs ? `Map drawn in ${crs.wmsSrs ?? crs.code}` : "Web Mercator map";
status.textContent = describe(app.getMapCrs?.() ?? null);
const stop = app.onMapCrsChange?.((crs) => (status.textContent = describe(crs)));
// in deactivate: stop?.();
```

`app.setMapCrs(id)` switches the map, for a layer the user picked that only
lines up in its own CRS. `id` is a preset id or `"EPSG:<code>"`, and `null` goes
back to the default map. It does what choosing the CRS in Settings does,
including marking the project unsaved, so call it on a user action rather than
on activation. It resolves to `false`, leaving the map alone, when the value
cannot be drawn or the renderer is not MapLibre:

```ts
const switched = await app.setMapCrs?.("EPSG:32632");
if (switched) app.addWmsLayer?.(/* ... */);
```

### Reading the viewport

A catalog or service browser that narrows its search to what the user can see
must read the extent through `app.getViewBounds()`, not
`app.getMap()?.getBounds()`. `getMap()` is null on the globe, so the second
form yields no bounds there — and a plugin that reads "no bounds" as "no
filter" then searches the whole world while its "current view only" checkbox
stays ticked, which is exactly the silent success an `engines` declaration is
meant to rule out. `getViewBounds` answers from whichever engine is primary
and unwraps an antimeridian crossing (east > 180), as `MapExtent` does
everywhere else in the app.

`getViewBounds` has its own `null`: no map mounted yet, the globe mid-morph
between scene modes, or a camera pointed away from Earth. Do not read that as
"no filter" — widening the search is the same lie in a second place. Refuse the
search and say the extent is unavailable, as the ArcGIS Hub panel does.

A frontend test scans every plugin that declares Cesium support, follows its
relative imports so a plugin split across a subdirectory is covered too, and
fails on a `getMap()`-routed bounds read — chained or split across two
statements. A call that deliberately branches on `getMap()` being null carries
an `engine-audit-allow: getMap-bounds` comment on its own line or just above
it, with the reason — the opt-out is scoped to that call, so a second bounds
read elsewhere in the same module still reports.

A plugin that drives the renderer directly branches on which handle is
non-null: `app.getMap()` on MapLibre, `app.getCesiumScene()` on the globe. The
Cesium handle carries the `@cesium/engine` namespace alongside the live widget,
scene, camera, and clock, so a plugin constructs Cesium objects (`SunLight`,
`JulianDate`, `Cartesian3`) without importing the engine itself — which is what
keeps Cesium off the 2D boot path. Its `primary` flag distinguishes the primary
map area from a grid pane; the built-in environment plugins bind to the
primary map only, as they do on MapLibre. The Sun simulation (native
`SunLight`, globe lighting, and the scene clock), Atmospheric Effects (the sky
box, `SkyAtmosphere` hue/saturation/brightness shifts, and the background
colour), the Flight Simulator (`camera.setView` each frame with navigation
inputs suspended), and the Clouds / Precipitation overlays (store tile layers)
are the reference implementations of this pattern. A plugin bound to the globe
must restore any scene state it changes on `deactivate`, because both engines
are rebuilt on a renderer swap and the host re-activates compatible plugins
against the new one.

### Sampling raster values

`app.readRasterWindow(layerId, options)` reads one band of a raster layer over
a geographic window, downsampled to a small grid. It is what the viewport
stretch uses: pair it with `getViewBounds()` to compute a rescale range from
the pixels actually on screen, rather than from the whole scene.

It resolves `null` when the layer is unavailable: missing, or not a raster the
control has loaded. Bounds that do not intersect the raster are **not** `null`.
That is a reading with an empty `values`, so check the length rather than only
the null. It reads from the nearest suitable overview for the requested
`width`/`height`, so a 32x32 window over a continent is a cheap batched read
rather than one request per sample.

`values` is row-major, and the two ways a cell can be unusable are different.
Unreadable tiles come back as `NaN`, but **NoData pixels keep their sentinel
value**, and a sentinel like `-9999` is perfectly finite. Filtering on
`Number.isFinite` alone therefore leaves the fill in and drags a min/max
stretch down to it. Compare against `reading.nodata` as well:

```typescript
const bounds = app.getViewBounds?.();
if (!bounds) return; // no map mounted, or the globe is mid-morph
const reading = await app.readRasterWindow?.(layerId, {
  bounds,
  band: 1,
  width: 32,
  height: 32,
  signal: controller.signal,
});
const values =
  reading?.values.filter(
    (value) => Number.isFinite(value) && value !== reading.nodata
  ) ?? [];
if (values.length === 0) return; // window missed the raster entirely
```

Pass a `signal` for anything driven by camera movement and abort the previous
read when a new one starts, so a fast pan does not queue a backlog of reads
whose results land out of order.

### Supporting the Mapbox renderer

The [Mapbox renderer](mapbox-renderer.md) draws with Mapbox GL JS, whose
runtime API is the Style Spec surface MapLibre grew out of: sources and style
layers (`addSource`, `addLayer`, `setPaintProperty`, `setLayoutProperty`,
`setFilter`, `getSource`, `getLayer`, `getStyle`, `moveLayer`), images
(`addImage`, `updateImage`), the camera (`getBounds`, `getZoom`, `easeTo`,
`jumpTo`, `fitBounds`, `project`, `unproject`), events (`on` / `off` / `once`),
the DOM (`getCanvas`, `getContainer`) and picking (`queryRenderedFeatures`).
`IControl` is the same contract, and `app.addMapControl` mounts a MapLibre-typed
control on the Mapbox map through an adapter that aliases the
`.maplibregl-ctrl-*` corner classes; the docked right-panel bridge the Web
Services panels use mounts through the same door. A plugin that stays on that
surface declares `engines: ["maplibre", "mapbox"]` and users can toggle it from
the Plugins menu on either 2D engine; the plugin manager re-activates it
against the new map on a renderer swap.

`app.getMap()` is `null` on Mapbox by design, so such a plugin must not reach
the map through it alone — that is the same silent no-op the globe rule above
guards against. Built-in plugins read the map through
`getStyleMap(app)` (`packages/plugins/src/plugins/style-map.ts`): the MapLibre
map when there is one, else the Mapbox map through MapLibre's types (the cast
the engine itself applies when hosting a control). External plugins do the
equivalent with `app.getMap?.() ?? app.getMapboxMap?.()`. The cast is honest
only for the shared surface; a mapbox-gl map has none of MapLibre's extensions:

- `addProtocol` / `removeProtocol` — `pmtiles://`, COG and other custom tile
  protocols do not load, which is why the COG raster control stays
  MapLibre-only (Overture Maps instead asks `maplibre-gl-overture-maps` for
  plain `.pmtiles` URLs, which mapbox-gl 3.30+ reads through its own tile
  provider). `setTransformRequest` — Mapbox takes `transformRequest`
  only at construction, so tile request headers (`setLayerRequestHeaders`, `setUrlRequestHeaders`,
  GeoLens private rasters) are MapLibre-only. Custom `CustomLayerInterface` layers
  (`capabilities.customLayers` is false on Mapbox). The terrain camera helpers
  (`calculateCameraOptionsFromCameraLngLatAltRotation`,
  `getCenterClampedToGround`): Mapbox kept the free camera those replaced, so
  the Flight Simulator flies it there through `setFreeCameraOptions` and a
  `MercatorCoordinate` carrying the altitude. The `transform` / `_camera`
  internals some upstream controls read.
- `getProjection()` differs in shape: `{ type: "globe" }` on MapLibre,
  `{ name: "globe" }` on Mapbox; `setProjection` takes `{ type }` on MapLibre
  and a name string (or `{ name }`) on Mapbox. Read both.
- MapLibre's `Popup` and `Marker` classes imported from `maplibre-gl` do not
  work on a mapbox-gl map: their update path reads `map._camera.transform` and
  throws on the first move. A plugin that needs markers on both engines
  positions a DOM element through `map.project` instead, as the Elements panel
  does. When an upstream library insists on constructing the engine's own
  classes, `app.getMapboxGl()` hands out the mapbox-gl namespace: the Geo Editor
  feeds its `Marker` / `LngLatBounds` to Geoman's map adapter and its `Popup` to
  `maplibre-gl-geo-editor`'s `createPopup` option (`geo-editor-mapbox.ts`),
  Street View feeds its `Marker` to `maplibre-gl-streetview`'s `createMarker`
  option, Layer Swipe feeds its `Map` to `maplibre-gl-swipe`'s `createMap`
  option, which builds the clipped comparison pane, and GeoAgent hands
  `maplibre-gl-geoagent`'s `mapEngine` option the whole namespace
  (`geoagent-map-engine.ts`) — not a narrowed subset, because its
  `run_maplibre_script` tool passes it straight to the script it runs. The
  pattern upstream is the same each time: the library keeps the element and its
  styling and takes only the engine class that positions it.
  A plugin that constructs a _second_ Mapbox map must also pass
  `app.getMapboxAccessToken()` in its constructor options: mapbox-gl reads its
  token from the global `mapboxgl.accessToken` unless handed one, and GeoLibre
  sets it per map, so a second map built without it renders nothing and logs
  every frame.

The same frontend audit that scans Cesium-capable plugins scans every plugin
declaring Mapbox support, follows its relative imports, and fails on a read
through `app.getMap()` that does not fall back to `getMapboxMap` on the same
line (mark a deliberate MapLibre-detection branch with
`engine-audit-allow: getMap-mapbox`) and on any of the MapLibre-only members
above (`engine-audit-allow: maplibre-only` for a call behind a runtime engine
check). Both opt-outs are scoped to the call, on its line or just above it.

Store layers work the same way on both 2D engines. A raster or WMS layer a
control created natively and mirrored into the store as an external native
layer (`externalNativeLayer: true` with `metadata.sourceId` and
`nativeLayerIds`, as the Web Services, basemap, Esri Wayback and USGS LiDAR
index controls do) is adopted by the Mapbox engine under those native ids — it
is not drawn twice, store visibility/opacity/removal apply to the control's
layer, and a style reload rebuilds it, exactly as MapLibre's layer-sync does.
A store layer the engine cannot compile from its `source` — a
`registerExternalNativeLayer` record with no drawable source, or a kind whose
pixels only the plugin can produce (`time-slider`, `timelapse`,
`openaerialmap-footprints`) — counts as plugin-owned (`isMapboxPluginLayer` in
`packages/map/src/mapbox-layers.ts`): the engine leaves drawing to the plugin
and only mirrors the store's visibility and opacity onto the plugin's
`nativeLayerIds` through the shared paint builders, honouring
`metadata.controlOwnsPaint`.

### What a MapLibre control gets on the globe

`app.addMapControl` works under Cesium too. The globe mounts the control's DOM
in the same four `.maplibregl-ctrl-{top,bottom}-{left,right}` corner containers
over its canvas — so the scoped CSS in `index.css` keeps applying — and hands
`onAdd` a MapLibre-shaped facade over the Cesium scene rather than a real
`Map`. The facade answers:

- `getContainer`, `getCanvas`, `isStyleLoaded`, and the `Evented` methods
  (`on` / `off` / `once` / `fire`). `getContainer` returns the sized canvas
  parent so controls can anchor their panels. Camera `movestart`, `move`, and
  `moveend`, canvas `resize`, and geographic mouse events reach subscriptions;
  pointer events over space are omitted because they have no ground location.
  The host removes these subscriptions when the globe is destroyed.
- `getCenter`, `getZoom`, `getBearing`, `getPitch` from the store's map view,
  and `jumpTo` / `flyTo` / `easeTo` by writing it back.
- `project`, `unproject`, and `getBounds` from the live scene: a coordinate is
  projected on the terrain surface, a screen point is picked against terrain
  then the ellipsoid, and the bounds come from the camera's view rectangle. A
  coordinate the scene cannot place reads as off-screen window coordinates, a
  screen point that misses the globe unprojects to the view centre, and a
  camera with no bounded view rectangle reports the whole world — the same
  shapes MapLibre's globe projection answers with, so a control keeps running
  instead of throwing mid-render.
- `setStyle(url)`, routed to the project basemap.
- Style Spec mutations (`addSource`, `removeSource`, `addLayer`, `removeLayer`,
  `setPaintProperty`, `setLayoutProperty`, `setFilter`, `getStyle`,
  `queryRenderedFeatures`, `querySourceFeatures`, and layer-scoped pointer
  events) are recorded into a shadow style, matching the ArcGIS control host.
  Layers mirrored into the GeoLibre store draw through `CesiumLayerSync`; other
  GeoJSON layers draw as ground-clamped globe entities (see "Plugin controls"
  in [the Cesium renderer](cesium-renderer.md)).

Only `addLayer` with `type: "custom"` **throws**: a MapLibre custom layer
expects MapLibre's own WebGL render pass, which does not exist on the globe, so
a silent no-op would leave a control reporting success while nothing appears.
`addMapControl` catches the throw and returns `false`, so a control that trips
it fails to mount rather than taking plugin activation down with it. A plugin
that needs custom WebGL or Cesium-native 3D geometry can add a globe branch
through `app.getCesiumScene()`, or keep the default `engines: ["maplibre"]`.

### Updating the browser address

The web host keeps `lat`, `lon`, and `zoom` synchronized with the primary map
view, debounced with `history.replaceState` so movement does not add Back
history entries, and `crs` with the CRS the map enters or leaves (a link's `crs`
that does not resolve stays as written). When a project URL
also carries coordinates, that view overrides
the project's saved center and zoom. Plugins can publish their current search state through the
optional, plugin-scoped API:

```typescript
app.setUrlParameters?.(new URLSearchParams({ ingvTime: "30d", ingvMag: "3,8" }));
```

Declare each writable name in `urlParameterNames`. Each call replaces all of
that plugin's declared parameters: omitted names are removed, and repeated
values are preserved. Other query parameters, the fragment, and history state
are retained. Host parameters such as `url`, `plugin`, `lat`, `lon`, `zoom`, and `crs`
are reserved, even if declared by a plugin. Use plugin-specific names to avoid
collisions with other plugins. A query name belongs to the first plugin that
registers it for writes; later plugins can still read it through URL dispatch,
but cannot write or clear it through this API. The host logs a registration
warning for conflicting declarations. These calls do not dispatch URL handlers again.
Deactivation and unregistration remove the plugin's parameters. Failed activation
clears parameters only if that activation published them, preserving untouched
inbound deep links for retries. Callbacks from an older activation cannot republish them.
Desktop hosts accept the API but leave the address unchanged. Older hosts may
omit it, so plugins should use optional chaining.

## Sandboxed external plugin manifests (`runtime` and `permissions`)

External plugins packaged as `.zip` archives or hosted manifests can run inside
an isolated capability sandbox instead of legacy host-context `blob:` execution.
Declare `runtime` (`"iframe"` or `"worker"`) and a `permissions` object in
`plugin.json`:

```json
{
  "id": "community-weather",
  "name": "Community Weather",
  "version": "1.0.0",
  "entry": "index.js",
  "runtime": "worker",
  "permissions": {
    "capabilities": ["mapRead", "layersWrite", "ui", "network", "storage"],
    "allowedHosts": ["api.open-meteo.com"],
    "maxUiNodes": 120
  }
}
```

- `runtime`: `"worker"` (default whenever `permissions` is declared; executes
  off the main thread in an opaque-origin `blob:` Web Worker spawned inside a
  `<iframe sandbox="allow-scripts">` launcher under
  `script-src blob:; worker-src blob:; connect-src 'none'` CSP and bridged to
  the host via a transferred `MessageChannel` port) or `"iframe"` (runs the
  bootstrap script directly inside `<iframe sandbox="allow-scripts">` under
  `script-src blob:; connect-src 'none'` CSP). Legacy `"host"` cannot be
  combined with `permissions` (legacy manifests without `runtime` or
  `permissions` continue to run in `"host"` mode for backward compatibility).
  Sandboxed plugins use classic `.js` entries and cannot inject host-document
  CSS.
- `permissions.capabilities`: explicit allowlist of sandbox RPC capabilities:
  `mapRead`, `mapWrite`, `layersRead`, `layersWrite` (removals are scoped to
  layers created by the plugin), `ui` (declarative JSON UI trees only, no raw
  HTML; host UI surfaces subscribe via `subscribeSandboxedPluginUi` and
  dispatch events through `host.dispatchUiEvent`), `network` (HTTPS GET via
  host proxy with `redirect: "error"`, `credentials: "omit"`, 2 MiB response
  cap, concurrency cap, private/local IPv4/IPv6 blocking, and `allowedHosts`
  enforcement), and `storage` (string key/value quota-bounded scoped storage).
- `permissions.allowedHosts`: exact public hostnames permitted for
  `network.fetch` (wildcards, paths, and private/loopback/IPv4-mapped IPv6
  hosts are rejected, as are local-network names: a single label such as
  `gis-server`, or a name under `.local`, `.lan`, `.home.arpa` or another
  local suffix, with or without a trailing dot; IDN hostnames are normalized
  to Punycode). `isPrivateHostname` in `@geolibre/core` holds the full list.
- `permissions.maxUiNodes`: maximum declarative UI nodes (including `select`
  options) accepted per `ui.render` call.
- Lifecycle & integrity: `createSandboxedExternalPlugin` returns an async
  `activate()` that awaits `SandboxedPluginHost.waitForActivation()` with a
  60-second default timeout (configurable via `activationTimeoutMs`). Guest
  load errors, activation errors, and timeouts tear down the sandbox, roll back
  activation in `PluginManager`, and report the error via
  `PluginManager.onActivationError` and `getLastActivationError`.
  `computePluginBundleHash` produces versioned `v2:<sha256>` digests covering
  `entrySource`, `styleSource`, `id`, `runtime`, `permissions`, `assistant`,
  and `activeByDefault`. Existing legacy unversioned (`v1`) pins remain
  verifiable and upgrade silently only when the manifest introduces no
  unreviewed `assistant` or `activeByDefault` declarations and matches any
  pinned plugin ID; otherwise the bundle is held back as `"changed"` for
  explicit reload approval. A registry install that pins an announced `v1`
  hash, for a URL with no `v2` pin, is the exception: its first load in the
  same page session accepts an `assistant` declaration, which that hash does
  not cover, when the hash and the plugin ID match. `activeByDefault: true`,
  `runtime` and `permissions` are still checked. The acceptance is not stored:
  if a plugin with an `assistant` declaration could not be loaded before a
  restart, it is held back until the user uninstalls it and installs it again.
