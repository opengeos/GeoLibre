import type { GeoEditorSettings } from "../geo-editor-settings";
import projectConstants from "../project-constants.json";
import type { LayerQuickFilter } from "./layer";

export interface MapViewState {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
  bbox?: [number, number, number, number];
}

/**
 * Multi-map (split/grid) support. The workspace can show several map panes in a
 * `rows x cols` grid. Pane 0 is always the *primary* map: it keeps the existing
 * single-map wiring (the global `mapView` + `basemap*` fields, the layer/style
 * panels, plugins, deck.gl). Panes 1..N are *secondary* maps described by
 * `SecondaryMapView` records: every pane shares the same basemap and the same
 * `layers`, but each secondary pane may override which layers are visible so
 * different panes can show different layers. When `syncView` is on,
 * panning/zooming any pane mirrors the camera to every other pane.
 */
export interface MapGridLayout {
  /** Grid rows (>= 1). */
  rows: number;
  /** Grid columns (>= 1). `rows * cols` is the total number of panes. */
  cols: number;
  /** When true, all panes share a synchronized camera. */
  syncView: boolean;
  /**
   * When true, layer visibility and styling stay synchronized across all panes
   * (secondary panes ignore per-pane overrides and edits from any pane write
   * through to the primary layer). Omitted / false means each secondary pane
   * may diverge independently.
   */
  syncLayers?: boolean;
  /**
   * Trailing cells that hold no map, for a number of maps that fills no grid
   * (five maps in a 2 x 3 grid). Omitted when there are none, so a file that
   * just lists fewer panes than its grid has cells still opens with the rest
   * filled by copies of the primary map.
   */
  emptyCells?: number;
}

/**
 * Which engine draws a map pane.
 *
 * `"maplibre"` is the 2D MapLibre GL map that owns the app's plugin, styling,
 * and deck.gl integrations. `"cesium"` is the 3D globe (see `CesiumCanvas`),
 * which renders the same shared store state — camera, basemap, layers, group
 * effects — through CesiumJS. `"mapbox"` is Mapbox GL JS and `"arcgis"` the
 * ArcGIS Maps SDK for JavaScript, loaded from Esri's CDN at runtime (see
 * `ArcgisCanvas`); both draw the same store state through their own engines.
 *
 * Used both for secondary panes ({@link SecondaryMapView.viewKind}) and for the
 * primary workspace ({@link GeoLibreProject.primaryRenderer}), so the two never
 * drift apart.
 */
export type MapRendererKind = "maplibre" | "cesium" | "mapbox" | "arcgis";

/**
 * The engine that draws the primary map area when a project says nothing. The
 * 2D map: it is the renderer every tool, plugin, and panel is wired to, so an
 * existing project (and a new one) opens exactly as it always did.
 */
export const DEFAULT_PRIMARY_RENDERER: MapRendererKind = "maplibre";

/**
 * Per-pane styling overrides for a single layer in a secondary split-view map
 * (issue #4139). Any omitted property inherits the primary layer's value.
 */
export interface SecondaryLayerStyleOverride {
  /** Layer opacity override in `[0, 1]`. */
  opacity?: number;
  /** Primary fill color override (`#rgb` or `#rrggbb`). */
  fillColor?: string;
  /** Primary stroke / outline color override (`#rgb` or `#rrggbb`). */
  strokeColor?: string;
}

/**
 * A non-primary map pane: shares the primary map's basemap and layers, with its
 * own camera, per-layer visibility overrides, and optional per-layer styling
 * overrides (opacity and color).
 */
export interface SecondaryMapView {
  /** Stable id, used as the React key and the sync-group registration id. */
  id: string;
  view: MapViewState;
  /** Optional user-entered label shown on the pane (e.g. a date or scenario). */
  label?: string;
  /**
   * Which rendering engine draws this pane. Defaults to `"maplibre"` (the 2D
   * map) when absent, so existing projects and panes are unchanged. `"cesium"`
   * renders a 3D globe (see {@link CesiumCanvas}) over the same shared layers.
   */
  viewKind?: MapRendererKind;
  /**
   * Per-layer visibility overrides keyed by layer id. A layer absent from this
   * map inherits the primary map's visibility (`layer.visible`); an entry forces
   * the layer visible (`true`) or hidden (`false`) in this pane only.
   */
  layerVisibility: Record<string, boolean>;
  /**
   * Per-layer styling overrides (opacity, fill color, stroke color) keyed by
   * layer id. Absent entries inherit the primary layer's style.
   */
  layerStyles?: Record<string, SecondaryLayerStyleOverride>;
  /**
   * Quick filters applied in this pane only, keyed by layer id, on top of the
   * layer's own filters. Small multiples are panes that each narrow the same
   * layer to one category or year. Unlike the overrides above, they still apply
   * while {@link MapGridLayout.syncLayers} locks the panes: that locks how a
   * layer looks, not which of its features a pane shows.
   */
  layerFilters?: Record<string, LayerQuickFilter[]>;
}

/** What data the on-map overview / minimap displays alongside its basemap. */
export type OverviewMapDatasetMode = "same" | "custom" | "basemap";

/** Map corner the overview / minimap docks to. */
export type OverviewMapPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/**
 * State for the optional on-map overview map / minimap (issue #4139).
 * Persisted in `.geolibre.json` only when modified from defaults.
 */
export interface OverviewMapConfig {
  /** Whether the overview map control is mounted on the map. */
  visible: boolean;
  /** Whether the overview map is folded to its compact corner button. */
  collapsed: boolean;
  /** Corner the overview map docks to. */
  position: OverviewMapPosition;
  /** Overview canvas width in CSS pixels. */
  width: number;
  /** Overview canvas height in CSS pixels. */
  height: number;
  /** Zoom offset relative to the primary map (negative values zoom out). */
  zoomOffset: number;
  /**
   * Which project layers the overview map displays:
   * - `"same"`: mirrors the primary map's visible layers.
   * - `"custom"`: displays only the layers listed in {@link layerIds} (even if
   *   hidden on the primary map, so the overview can show a different dataset).
   * - `"basemap"`: shows only the overview basemap without project layers.
   */
  datasetMode: OverviewMapDatasetMode;
  /** Layer ids displayed when {@link datasetMode} is `"custom"`. */
  layerIds: string[];
  /** Optional basemap style URL override; absent follows the active project basemap. */
  basemapStyleUrl?: string;
}

/** Shared bounds for the overview map dimensions and zoom offset. */
export const OVERVIEW_MAP_WIDTH_BOUNDS = Object.freeze({ min: 140, max: 600 });
export const OVERVIEW_MAP_HEIGHT_BOUNDS = Object.freeze({ min: 100, max: 480 });
export const OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS = Object.freeze({ min: -12, max: 4 });

export const DEFAULT_OVERVIEW_MAP_CONFIG: OverviewMapConfig = Object.freeze({
  visible: false,
  collapsed: false,
  position: "bottom-left",
  width: 250,
  height: 180,
  zoomOffset: -4,
  datasetMode: "same",
  layerIds: Object.freeze([] as string[]) as string[],
});

/** The default single-map grid (one pane, sync enabled so it turns on cleanly). */
export const DEFAULT_MAP_GRID_LAYOUT: MapGridLayout = {
  rows: 1,
  cols: 1,
  syncView: true,
};

/** Maximum rows or columns in the map grid (so at most a 4x4 = 16-pane grid). */
export const MAX_MAP_GRID_DIM = 4;

/**
 * Maximum maps in a small-multiples grid, counting the primary map: a year of
 * months beside the map that shows them all. Chrome keeps at most 16 WebGL
 * contexts alive per page and drops the oldest one, the primary map's, when a
 * 17th is created, so this leaves room for the overview map and other canvases
 * that need a context of their own.
 */
export const MAX_SMALL_MULTIPLES = 13;

/**
 * Live multi-user collaboration (issue #307). These types describe the
 * *ephemeral* session state the store holds while a live session is active. It
 * is intentionally never written to the `.geolibre.json` project file (the
 * `project.ts` serializers never read it) and never tracked in undo history (the
 * store's `partialize` never lists it), so it resets cleanly on reload.
 */
export type CollaborationRole = "host" | "guest";

/** Whether guests may edit (`co-edit`) or only watch (`view-only`). */
export type CollaborationMode = "view-only" | "co-edit";

export interface ParticipantIdentity {
  provider: string;
  userId: string;
  username: string;
}

export interface CollabInvite {
  token: string;
  role: CollaborationMode;
  createdAt: number;
  maxUses?: number;
  useCount: number;
  revoked: boolean;
}

export interface CollaborationParticipant {
  clientId: string;
  displayName: string;
  color: string;
  role: CollaborationRole;
  /**
   * Host-set per-participant edit override (#754). `null` follows the session
   * `mode`; `true`/`false` pins this participant to can-edit / view-only. Always
   * `null` for the host (the host can always edit).
   */
  editOverride: boolean | null;
  /** Optional account identity when signed-in identity binding is enabled. */
  identity?: ParticipantIdentity | null;
}

/** A remote participant's live cursor + viewport, used to render presence. */
export interface CollaborationPresence {
  displayName: string;
  color: string;
  cursor?: { lng: number; lat: number } | null;
  view?: MapViewState | null;
}

/** One in-session chat message (#754). Ephemeral; never persisted to a project. */
export interface CollaborationChatMessage {
  /** Server-assigned id (stable React key / dedupe). */
  id: string;
  /** clientId of the author. */
  clientId: string;
  displayName: string;
  color: string;
  text: string;
  /** Optional map coordinate the author attached; clickable to recenter. */
  coordinate?: { lng: number; lat: number } | null;
  /** Server-assigned epoch-ms timestamp. */
  ts: number;
}

export interface CollaborationState {
  /** True once connected and joined to a session. */
  isActive: boolean;
  /** True while connecting/reconnecting (UI shows a spinner). */
  connecting: boolean;
  sessionId: string | null;
  clientId: string | null;
  role: CollaborationRole | null;
  mode: CollaborationMode;
  selfName: string;
  selfColor: string;
  participants: CollaborationParticipant[];
  /** Remote presence keyed by participant clientId (never includes self). */
  presence: Record<string, CollaborationPresence>;
  /** When true, this participant's camera follows the host's viewport. */
  followHost: boolean;
  /** Recent session chat, oldest first, capped to a bounded window (#754). */
  chat: CollaborationChatMessage[];
  /** Session flag requiring participants to be signed in. */
  requireIdentity: boolean;
  /**
   * Whether the connected relay has an identity issuer configured. False (the
   * default) means it cannot verify a sign-in, so the host UI hides the
   * "require a signed-in account" toggle instead of offering a gate that would
   * lock every guest out.
   */
  identitySupported: boolean;
  /** Layer IDs marked locked by the host. */
  lockedLayerIds: string[];
  /** Active session invites minted by host. */
  invites: CollabInvite[];
  /** Last human-readable error, surfaced in the Collaborate dialog. */
  error: string | null;
}

/** Map projection the renderer uses. Mirrors the GlobeControl toggle. */
export type MapProjection = "globe" | "mercator";

/**
 * Unit system the scale bar reports distances in. `"metric"` uses m/km,
 * `"imperial"` uses ft/mi, and `"nautical"` uses nautical miles.
 */
export type MapScaleUnit = "metric" | "imperial" | "nautical";

export interface MapPreferences {
  /** Project-specific GeoEditor form fields and automatic popup preference. */
  geoEditor?: GeoEditorSettings;
  restrictBounds: boolean;
  bounds: [number, number, number, number];
  minZoom: number;
  maxZoom: number;
  maxPitch: number;
  renderWorldCopies: boolean;
  projection: MapProjection;
  /**
   * Celestial body / ellipsoid the project's coordinates describe (keys into the
   * ellipsoid registry in `@geolibre/core`). Drives measurement radii and pairs
   * with planetary basemaps. Defaults to `"earth"` (WGS 84).
   */
  ellipsoidId: string;
  /**
   * Unit system the scale bar displays. Defaults to `"metric"`; switch to
   * `"imperial"` for feet/miles or `"nautical"` for nautical miles.
   */
  scaleUnit: MapScaleUnit;
  /**
   * Whether the status bar resolves and shows the ground elevation under the
   * pointer (issue #1813). **Defaults to `false`**: with 3D terrain off the
   * lookup falls back to the public Open-Meteo service, so hovering would send
   * coordinates off the device for a readout the user never asked for. Toggled
   * from Controls -> Elevation.
   */
  showPointerElevation: boolean;
  /** Whether the built-in 3D terrain control and terrain surface are enabled. */
  terrainEnabled: boolean;
  /**
   * Optional Cesium Ion terrain asset used by the globe when terrain is enabled.
   * Ignored by 2D renderers; absent means the renderer's normal global source.
   */
  terrainIonAssetId?: number;
  /**
   * Vertical exaggeration of the 3D terrain, as set in Terrain settings.
   * Absent means the renderer default (1).
   */
  terrainExaggeration?: number;
  /**
   * HTTP(S) URL of the Cloud Optimized GeoTIFF DEM the 3D terrain is drawn
   * from. Absent means the renderer's built-in global terrain. A DEM opened
   * from a local file has no URL to save, so it is not kept.
   */
  terrainSource?: string;
  /**
   * Whether a custom terrain DEM is surrounded by the global terrain, so it
   * does not stand as a raised block with vertical walls (#3470). Absent means
   * the default for the source: on for a DEM read from a URL, off for a local
   * file, which should not send requests off the device unasked.
   */
  terrainFillOutside?: boolean;
  /** Mapbox-only style. New projects use Streets; absent follows the shared basemap. */
  mapboxStyleUrl?: string;
  /**
   * ArcGIS-only basemap: an Esri basemap style id (`arcgis/streets`,
   * `arcgis/imagery`, `osm/standard`, ...). New projects use Streets. Absent
   * follows the shared basemap, translated to tiles the SDK can draw; the id
   * is also set aside when no ArcGIS API key is configured, since Esri's
   * basemap styles service requires one.
   */
  arcgisBasemap?: string;
  /**
   * ArcGIS-only projection of the flat map, as a WKID the ArcGIS Maps SDK
   * resolves (`54099` Spilhaus, `54030` Robinson, ...). Absent means Web
   * Mercator. Vector layers are reprojected on the client; tiled layers and
   * basemaps cannot be, so they do not draw in another projection. The globe
   * (a `SceneView`) ignores it. See `arcgis-projection.ts`.
   */
  arcgisWkid?: number;
  /**
   * Coordinate reference system of the flat MapLibre map (issue #1128): a
   * preset id from `MAP_CRS_PRESETS` (polar and simple-cylindrical grids of
   * Earth, the Moon, Mars and other bodies) or `"EPSG:<code>"`. Absent means
   * the default Web Mercator map or globe. Tiles are not reprojected, so only
   * GeoJSON, image/video overlays and WMS or ArcGIS export layers (asked for
   * each tile's box in this CRS) draw; XYZ, vector tile and plugin layers are
   * set aside, and the globe and terrain are off. See `map-crs.ts`.
   */
  mapCrs?: string;
  /** Cesium imagery override; absent follows the shared project basemap. */
  cesiumBasemap?: import("../cesium-imagery").CesiumBasemapId;
  /**
   * Notation the status bar reports the pointer coordinate in: `"dd"` decimal
   * degrees (default), `"dms"` degrees/minutes/seconds, `"ddm"` degrees and
   * decimal minutes, `"utm"` zone easting/northing, `"mgrs"`/`"usng"` grid
   * references, or `"epsg"` x/y in the CRS named by `coordinateEpsgCode`.
   * Stored as a string rather than a union so `@geolibre/core` does not have to
   * depend on the formatter, which lives with the app's DMS helpers and the
   * Gridlines plugin's UTM projection; the app normalises unknown values to
   * `"dd"`.
   */
  coordinateFormat: string;
  /**
   * EPSG code the `"epsg"` coordinate format projects the pointer into, e.g.
   * `3857` or `32618`. Kept beside `coordinateFormat` rather than inside it so
   * the code survives cycling through the other notations. Absent means the
   * app default (EPSG:3857).
   */
  coordinateEpsgCode?: number;
  /**
   * Whether the map fits to a layer's extent after data is added (Add Data
   * menus, drag-and-drop, file import, tool outputs). Defaults to `true`; turn
   * it off to keep the current view. Explicit "Zoom to layer" actions always
   * fit regardless of this setting.
   */
  zoomToNewLayers: boolean;
  /**
   * Whether directional edge arrows point to selected or related features
   * outside the current map viewport (#3456). Defaults to `false`.
   */
  offscreenFeatureArrows: boolean;
  /**
   * Accuracy threshold in metres for CRS transformation warnings before placing
   * data (issue #4169). When a required transformation has worse accuracy than
   * this threshold (or unknown/ballpark accuracy), the app warns and asks the
   * user to cancel or explicitly continue. `0` requires exact transforms only;
   * `null` disables warnings for approximate transforms (unavailable transforms
   * still warn). Absent means the default threshold (1 m).
   */
  crsTransformAccuracyThresholdMeters?: number | null;
  /**
   * Optional attribute field name used to include unselected features in the
   * same layer that share the selected feature's value when showing off-screen
   * feature arrows (for example, an owner or group column). Absent or empty
   * means only selected features are shown.
   */
  offscreenFeatureRelationField?: string;
}

export interface RuntimeEnvironmentVariable {
  key: string;
  value: string;
  enabled: boolean;
  /**
   * Absent or `true`: the value is a secret (desktop keeps it in the OS
   * keychain; every egress removes it). `false`: an ordinary value saved in the
   * project and kept on share/export.
   */
  secret?: boolean;
}

declare global {
  interface Window {
    // Runtime environment variables published from project preferences. Shared
    // here so the desktop app and plugins type the global from one source.
    __GEOLIBRE_RUNTIME_ENV__?: Record<string, string>;
  }
}

/**
 * Geocoding backend selection persisted in the project. The provider id keys
 * into the geocoding registry in `@geolibre/core`; API keys are stored per
 * provider so switching backends does not discard the others' keys. Empty
 * endpoint overrides fall back to the provider's default endpoints.
 */
export interface GeocodingPreferences {
  /** Restrict geocoding requests to relative or loopback origins only. */
  localOnly?: boolean;
  providerId: string;
  /** Per-provider API key / access token, keyed by provider id. */
  apiKeys: Record<string, string>;
  /** Optional custom forward endpoint (else the provider default). */
  forwardEndpoint?: string;
  /** Optional custom reverse endpoint (else the provider default). */
  reverseEndpoint?: string;
  /** Contact email sent to identify the client (used by Nominatim). */
  email?: string;
  /** Named organization-hosted ArcGIS GeocodeServer locators. */
  locators?: GeocodingLocator[];
  /** The {@link GeocodingLocator.id} used by the `arcgis-locator` provider. */
  locatorId?: string;
}

/**
 * An organization-hosted ArcGIS GeocodeServer locator. Everything here is
 * nonsecret: the URL is stored without its query string, so a pasted token never
 * reaches the project file, and a secured locator borrows the token of the
 * portal named by `portalUrl` at request time.
 *
 * The capability fields are read from the service's `?f=json` metadata when the
 * locator is checked in Settings; they are absent until then.
 */
export interface GeocodingLocator {
  /** Stable id, unique within the project. */
  id: string;
  /** Display name, e.g. "County Parcel Locator". */
  name: string;
  /** The GeocodeServer base URL, ending in `/GeocodeServer`. */
  url: string;
  /** Portal whose sign-in authorizes this locator, when it is secured. */
  portalUrl?: string;
  /** The single-line input field the locator publishes (usually `SingleLine`). */
  singleLineField?: string;
  /** The structured input fields the locator publishes, in service order. */
  addressFields?: string[];
  /** Whether the service advertises `reverseGeocode`. */
  reverse?: boolean;
  /** Whether the service advertises `suggest`. */
  suggest?: boolean;
  /**
   * The published input field a search string goes to, chosen by the user for
   * a locator whose inputs are structured (an asset or parcel ID field, say).
   * Unset means the single-line field, or the only published field.
   */
  searchField?: string;
}

export interface ProjectPreferences {
  map: MapPreferences;
  environmentVariables: RuntimeEnvironmentVariable[];
  geocoding: GeocodingPreferences;
}

export type ProjectPluginControlPosition =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

export interface ProjectPluginState {
  manifestUrls: string[];
  activePluginIds: string[];
  mapControlPositions: Record<string, ProjectPluginControlPosition>;
  settings: Record<string, unknown>;
}

export const DEFAULT_PROJECT_PREFERENCES: ProjectPreferences =
  projectConstants.DEFAULT_PROJECT_PREFERENCES as unknown as ProjectPreferences;

/**
 * A single user override for one legend item, keyed in {@link LegendConfig.overrides}
 * by a stable item key (a layer id for a whole entry, or `${layerId}::${index}`
 * for an individual class within a graduated/categorized entry).
 */
export interface LegendItemOverride {
  /** User-supplied label that replaces the auto-generated one. */
  label?: string;
  /** When true, the item is omitted from the rendered legend. */
  hidden?: boolean;
}

/** Swatch shape for a hand-authored legend item. */
export type LegendCustomShape = "square" | "circle" | "line";

/** One hand-authored legend item: a color swatch plus its label. */
export interface LegendCustomItem {
  /** Display label (e.g. an NLCD class name). */
  label: string;
  /** Swatch color as a CSS color (typically `#rrggbb`). */
  color: string;
  /** Swatch shape; defaults to `"square"`. */
  shape?: LegendCustomShape;
  /**
   * Symbol size in map pixels (circle radius / line width). Carried so that
   * customizing a proportional-symbol entry keeps the graduated sizes it was
   * seeded from instead of flattening every symbol to one size.
   */
  size?: number;
}

/**
 * A hand-authored legend entry. Keyed by layer id it REPLACES that layer's
 * auto-derived classes (the fallback when automatic derivation is wrong or
 * impossible, e.g. a paletted land-cover raster like NLCD); keyed by a
 * `custom:` id it renders as a standalone section not tied to any layer.
 */
export interface LegendCustomEntry {
  /** Optional heading; a layer-keyed entry falls back to the layer name. */
  title?: string;
  /** The items to render, top to bottom. */
  items: LegendCustomItem[];
}

/** Map corner the on-map legend panel docks to. */
export type LegendPanelPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/**
 * User customizations for the legend (the on-map Legend panel and the Print
 * Layout legend). The legend itself is always derived from the visible layers'
 * symbology; this record only stores the edits layered on top (title, ordering,
 * per-item rename/hide, hand-authored entries), so it survives layer additions
 * and removals and is persisted in the `.geolibre.json` project.
 */
export interface LegendConfig {
  /** Heading drawn above the legend entries. */
  title: string;
  /** When true, classes are grouped under a per-layer heading. */
  groupByLayer: boolean;
  /**
   * Custom top-level entry order by layer id, top-first. Layer ids not listed
   * keep their default order after the listed ones.
   */
  order: string[];
  /** Per-item overrides keyed by stable item key. */
  overrides: Record<string, LegendItemOverride>;
  /**
   * Hand-authored entries keyed by layer id (replacing that layer's
   * auto-derived classes) or by a standalone `custom:` id. See
   * {@link LegendCustomEntry}.
   */
  customEntries?: Record<string, LegendCustomEntry>;
  /** Whether the on-map Legend panel is open (persisted with the project). */
  panelVisible?: boolean;
  /** Whether the open panel is collapsed to just its header bar. */
  panelCollapsed?: boolean;
  /** Map corner the on-map Legend panel docks to; defaults to `"top-left"`. */
  panelPosition?: LegendPanelPosition;
  /**
   * User-resized panel width in px (via the corner drag handles). Absent means
   * the default width; height absent means auto-fit to content within the map.
   */
  panelWidth?: number;
  /** User-resized panel height in px. See {@link LegendConfig.panelWidth}. */
  panelHeight?: number;
}

// Frozen so the shared singleton can be safely spread (`{ ...DEFAULT_LEGEND_CONFIG }`)
// at call sites without risk of a future in-place mutation corrupting the nested
// `order`/`overrides` references that the spread keeps sharing.
export const DEFAULT_LEGEND_CONFIG: LegendConfig = Object.freeze({
  title: "Legend",
  groupByLayer: true,
  order: Object.freeze([] as string[]) as string[],
  overrides: Object.freeze({} as Record<string, LegendItemOverride>) as Record<
    string,
    LegendItemOverride
  >,
});
