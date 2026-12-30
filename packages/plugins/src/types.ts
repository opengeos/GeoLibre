import type { JSONSchema, Tool } from "@strands-agents/sdk";
import type {
  CrsTransformMetadataRecord,
  ExternalNativePaintBridge,
  ExternalNativePaintMode,
  GeoLibreLayer,
  GeoLibreProject,
  LayerCapabilityFlags,
  LayerLibraryEntry,
  LayerPopupConfig,
  LayerStyle,
  MapRendererKind,
  ProcessingToolProvider,
  ZarrLayerSelector,
} from "@geolibre/core";
import type {
  QueryGeometry as ZarrQueryGeometry,
  QueryOptions as ZarrQueryOptions,
  QueryResult as ZarrQueryResult,
  Selector as ZarrSelector,
} from "@carbonplan/zarr-layer";
import type { CesiumSceneHandle } from "@geolibre/map";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import type { AddProtocolAction, IControl, Map as MapLibreMap } from "maplibre-gl";
import type { OvertureTheme } from "maplibre-gl-overture-maps";
import type * as Proj4 from "proj4";
import type { TemporalLayerAdapter } from "./plugins/temporal-layers";
import type { GeoLibreToolbarLabel } from "./toolbar-menu-label";

export type GeoLibreMapControlPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/**
 * The CRS the primary map is drawn in, when it is not the default Web Mercator
 * map or globe (`preferences.map.mapCrs`, see docs/maplibre-renderer.md).
 */
export interface GeoLibreMapCrs {
  /** The `preferences.map.mapCrs` value: a preset id or `"EPSG:<code>"`. */
  id: string;
  /** The authority code the map is registered under, such as `"EPSG:25832"`. */
  code: string;
  /**
   * The label WMS and ArcGIS export layers on the map ask servers for instead
   * of {@link code}, set only when the two differ (the planetary presets,
   * whose IAU codes servers do not read). Match a server's capabilities
   * against `wmsSrs ?? code`.
   */
  wmsSrs?: string;
}

/** Built-in panels shared by plugins and the scripting API. */
export type GeoLibreControlPanelId = "bookmark" | "search" | "measure" | "minimap" | "print";

/** Options for the host's overview map. */
export interface GeoLibreMinimapOptions {
  /** Zoom relative to the main map; negative values show more context. Default -4. */
  zoomOffset?: number;
  /** Width in pixels. Must be positive. Default 250. */
  width?: number;
  /** Height in pixels. Must be positive. Default 180. */
  height?: number;
  /** Open as its on-map button only, with the overview hidden. Default false. */
  collapsed?: boolean;
  /** Map corner the overview map docks to. Default `"bottom-left"`. */
  position?: GeoLibreMapControlPosition;
  /** Which layers the overview map shows: `"same"`, `"custom"`, or `"basemap"`. */
  datasetMode?: "same" | "custom" | "basemap";
  /** Layer ids displayed when `datasetMode` is `"custom"`. */
  layerIds?: string[];
  /** Optional alternate basemap style URL for the overview map. */
  basemapStyleUrl?: string;
}

/** Distance units the host's Measure panel can report. */
export type GeoLibreMeasureDistanceUnit =
  | "meters"
  | "kilometers"
  | "miles"
  | "feet"
  | "yards"
  | "nautical-miles";

/** Area units the host's Measure panel can report. */
export type GeoLibreMeasureAreaUnit =
  | "square-meters"
  | "square-kilometers"
  | "square-miles"
  | "hectares"
  | "acres"
  | "square-feet";

/** Options for the host's Measure panel. */
export interface GeoLibreMeasureOptions {
  /**
   * Open as its on-map ruler button only, with the panel closed and the tool
   * idle until the viewer clicks it. Default false.
   */
  collapsed?: boolean;
  /** Unit for distances. Default `"kilometers"`. */
  distanceUnit?: GeoLibreMeasureDistanceUnit;
  /** Unit for areas. Default `"square-kilometers"`. */
  areaUnit?: GeoLibreMeasureAreaUnit;
}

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

export interface GeoLibreExternalNativeLayerRegistration {
  id: string;
  name: string;
  /** Optional host layer-group id that should contain this layer. */
  groupId?: string;
  type?: GeoLibreLayer["type"];
  source?: Record<string, unknown>;
  geojson?: FeatureCollection;
  nativeLayerIds: string[];
  sourceIds?: string[];
  sourceId?: string;
  beforeId?: string;
  opacity?: number;
  style?: Partial<LayerStyle>;
  metadata?: Record<string, unknown>;
  sourcePath?: string;
  /**
   * Who paints the registered native layer(s). Default `"geolibre"`: the layer
   * is an ordinary MapLibre layer, so the Style panel's paint editors apply to
   * it through `setPaintProperty`.
   *
   * Pass `"plugin"` for a MapLibre `CustomLayerInterface` (WebGL) layer, or any
   * layer whose pixels the plugin draws itself. Such a layer has no MapLibre
   * paint properties, so GeoLibre hides the paint editors it cannot apply
   * (raster brightness/saturation/contrast/hue, the vector paint controls)
   * instead of offering inert sliders, and keeps only the generic operations:
   * insert-below, zoom range, visibility, reorder, remove. Supply
   * {@link paintBridge} to keep opacity live as well.
   */
  paintMode?: ExternalNativePaintMode;
  /**
   * Setters that forward GeoLibre's generic controls to a `paintMode: "plugin"`
   * layer's own API (e.g. `zarrLayer.setOpacity`). Supplying `setOpacity` keeps
   * the Style and Layers panel Opacity sliders live for the layer; without it
   * they are hidden. Implies `paintMode: "plugin"`, even for a bridge that
   * supplies only `restore`.
   *
   * `restore(beforeId)` is called during layer sync when a full style swap (a
   * basemap change) has dropped a registered native layer from the map.
   *
   * The setters are called on change only, not on every layer sync. They are
   * held outside the layer record (functions cannot be serialized into a
   * project file), so re-register the layer after a project is reloaded to
   * restore the bridge, and call `unregisterExternalNativeLayer` on
   * `deactivate` to drop it.
   */
  paintBridge?: ExternalNativePaintBridge;
}

/**
 * Options shared by the raster/tile registration helpers
 * ({@link GeoLibreAppAPI.addTileLayer}, {@link GeoLibreAppAPI.addWmtsLayer},
 * {@link GeoLibreAppAPI.addWmsLayer}). They mirror the MapLibre raster `source`
 * fields a tile service typically advertises, so the layer renders with the
 * right extent, zoom range, and attribution without the plugin touching the
 * map.
 */
export interface GeoLibreTileLayerOptions {
  /** Tile size in pixels (default 256). */
  tileSize?: number;
  /** Attribution string shown in the map's attribution control. */
  attribution?: string;
  /** Visible extent as `[west, south, east, north]` in WGS84 degrees. */
  bounds?: [number, number, number, number];
  /** Minimum zoom at which tiles are requested. */
  minzoom?: number;
  /** Maximum zoom at which tiles are requested. */
  maxzoom?: number;
  /** Tile y-axis scheme; `"tms"` flips the y origin. Defaults to `"xyz"`. */
  scheme?: "xyz" | "tms";
  /** Initial visibility (default true). */
  visible?: boolean;
  /** Initial opacity in [0, 1] (default 1). */
  opacity?: number;
  /** Insert the new layer directly beneath the layer with this id. */
  beforeLayerId?: string;
  /**
   * Provenance fields merged into the new layer's `metadata`, e.g. the
   * catalogue record id, a link to its metadata page, the publisher, or the
   * licence. Shown in the layer's Metadata dialog and saved with the project,
   * so the layer keeps the trace of where it was found. Must be a plain
   * JSON-serializable object. Credential-named fields (`token`, `apiKey`, ...)
   * are stripped when the project is shared or exported.
   */
  metadata?: Record<string, unknown>;
}

/**
 * Options for {@link GeoLibreAppAPI.addVectorTileLayer}. Vector tiles carry no
 * styling, so the plugin names the tileset's source layers to draw; GeoLibre
 * styles them like a vector tile layer added from Add Data.
 */
export interface GeoLibreVectorTileLayerOptions {
  /** The tileset's source layer names to draw (at least one). */
  sourceLayers: string[];
  /** Tile extent as `[west, south, east, north]` in WGS84 degrees. */
  bounds?: [number, number, number, number];
  /** Minimum zoom at which tiles are requested (0–24). */
  minzoom?: number;
  /** Maximum zoom at which tiles are requested (0–24); overzoomed beyond it. */
  maxzoom?: number;
  /** Initial visibility (default true). */
  visible?: boolean;
  /** Initial opacity in [0, 1] (default 1). */
  opacity?: number;
  /** Insert the new layer directly beneath the layer with this id. */
  beforeLayerId?: string;
  /**
   * Provenance fields merged into the new layer's `metadata`, as for
   * {@link GeoLibreTileLayerOptions.metadata}. GeoLibre's own keys win.
   */
  metadata?: Record<string, unknown>;
  /**
   * Headers sent with the layer's tile and TileJSON requests, such as
   * `Authorization` for a service that needs the signed-in user. Held in memory
   * for the session only: never saved with the project or shared. Replace them
   * with {@link GeoLibreAppAPI.setLayerRequestHeaders}, e.g. after a token
   * refresh. MapLibre maps only.
   */
  headers?: Record<string, string>;
}

/**
 * Options for {@link GeoLibreAppAPI.addPMTilesLayer}. GeoLibre reads the
 * archive's tile type, zoom range and extent from its header, and a vector
 * archive's source layers from its metadata.
 */
export interface GeoLibrePMTilesLayerOptions {
  /**
   * The vector archive's source layer names to draw. Defaults to every layer
   * the archive's metadata lists; required when it lists none. Not for a
   * raster archive.
   */
  sourceLayers?: string[];
  /** Initial visibility (default true). */
  visible?: boolean;
  /** Initial opacity in [0, 1] (default 1). */
  opacity?: number;
  /**
   * Merged over GeoLibre's default style; the outline follows `fillColor`
   * unless `strokeColor` is set. Saved with the project like a style set in
   * the Style panel.
   */
  style?: Partial<LayerStyle>;
  /** Insert the new layer directly beneath the layer with this id. */
  beforeLayerId?: string;
  /**
   * Provenance fields merged into the new layer's `metadata`, as for
   * {@link GeoLibreTileLayerOptions.metadata}. GeoLibre's own keys win.
   */
  metadata?: Record<string, unknown>;
  /**
   * Request headers, such as `Authorization`, sent with range requests through
   * GeoLibre's shared PMTiles reader. Nonempty headers are rejected for archives
   * GeoLibre signs for S3. Headers stay in memory for the session. Replace them
   * with {@link GeoLibreAppAPI.setLayerRequestHeaders} after a token refresh.
   */
  headers?: Record<string, string>;
  /**
   * Attribution string shown in the map's attribution control, as for
   * {@link GeoLibreTileLayerOptions.attribution}. Saved with the project.
   */
  attribution?: string;
}

/** A Layer Library entry, with where it came from. */
export interface GeoLibreLayerLibraryItem extends LayerLibraryEntry {
  /** `"deployment"` for the policy's bundle, `"user"` for My Data. */
  origin: "deployment" | "user";
}

/** Options for {@link GeoLibreAppAPI.addLayerFromLibrary}. */
export interface GeoLibreAddLayerFromLibraryOptions {
  /** Insert the new layer directly beneath the layer with this id. */
  beforeLayerId?: string;
  /**
   * Request headers, as for {@link GeoLibrePMTilesLayerOptions.headers}.
   * Held in memory for the session and never saved with the project. The entry's
   * URL must be `https://`, or for tiles and archives `http://` on a loopback host.
   */
  headers?: Record<string, string>;
}

/**
 * Options for {@link GeoLibreAppAPI.addWmsLayer}. The GetMap tile URL is built
 * from the service `url` plus `layers`, so the plugin passes the WMS request
 * parameters instead of a tile URL template.
 */
export interface GeoLibreWmsLayerOptions extends GeoLibreTileLayerOptions {
  /** WMS service endpoint (the GetMap base URL). */
  url: string;
  /** Comma-separated WMS layer name(s) to request. */
  layers: string;
  /** Comma-separated style name(s) (default empty: the server default). */
  styles?: string;
  /** Image format, e.g. `"image/png"` (default) or `"image/jpeg"`. */
  format?: string;
  /** Request transparent tiles (default true). */
  transparent?: boolean;
  /**
   * WMS protocol version: `"1.1.1"` (default) or `"1.3.0"`. Version 1.3.0
   * sends `CRS` instead of `SRS`; some servers accept only one version.
   */
  version?: string;
  /**
   * CRS the tiles are requested in (default `"EPSG:3857"`), for a server that
   * does not offer Web Mercator: a geographic CRS (`"EPSG:4326"`,
   * `"EPSG:4258"`, `"EPSG:6706"`, `"CRS:84"` with version 1.3.0) or any other
   * `"EPSG:<code>"`, e.g. `"EPSG:25832"`. The desktop app redraws these tiles
   * into Web Mercator; the web build still sends the Web Mercator BBOX, so
   * such a layer stays blank there. Any other value throws.
   */
  crs?: string;
  /**
   * Pass `false` when the service's capabilities mark the requested layers
   * `queryable="0"`: identify then sends no GetFeatureInfo for this layer and
   * says the layer provides no feature information. Omitted or `true`, the
   * layer is queried.
   */
  queryable?: boolean;
}

/** Options for adding a host-managed WFS GetFeature layer. */
export interface GeoLibreWfsLayerOptions {
  /** WFS service endpoint. */
  url: string;
  /** Feature type name advertised by the WFS service. */
  typeName: string;
  /** WFS protocol version (default "2.0.0"). */
  version?: string;
  /**
   * Optional WGS84 extent as [west, south, east, north]. A request extent is a
   * single rectangle, so it must not cross the antimeridian: `west` greater than
   * `east` throws instead of being read as a Pacific-spanning box.
   */
  bbox?: [number, number, number, number];

  /**
   * Maximum number of features to request, sent as `count` (WFS 2.x) or
   * `maxFeatures` (earlier versions). A positive integer; defaults to 1000.
   * Stored in the layer's request URL, so refresh and reopened projects use it.
   */
  maxFeatures?: number;

  /**
   * Provenance fields merged into the new layer's `metadata`, as for
   * {@link GeoLibreTileLayerOptions.metadata}. GeoLibre's own WFS request keys
   * win over a field of the same name.
   */
  metadata?: Record<string, unknown>;
}

/**
 * What {@link GeoLibreAppAPI.importLayerStyle} did. `warnings` lists what the
 * style asked for that GeoLibre could not represent. On failure, `invalid`
 * means the text is not a style in any format read, `no-match` that it parsed
 * but describes no symbology the layer can wear, `unsupported-layer` that the
 * layer is not a vector layer (only GeoJSON and vector-tile layers take one).
 */
export type GeoLibreImportLayerStyleResult =
  | { ok: true; warnings: string[] }
  | { ok: false; reason: "invalid" | "no-match" | "unsupported-layer"; warnings: string[] };

/** Overture Maps themes available through the host's official PMTiles source. */
export type GeoLibreOvertureTheme = OvertureTheme;

/** Parameters for a bounded Overture Maps feature query. */
export interface GeoLibreOvertureQuery {
  /** Overture theme archive to query. */
  theme: GeoLibreOvertureTheme;
  /** MVT source layer inside the theme, e.g. `building` or `segment`. */
  sourceLayer: string;
  /** Query bounds as `[west, south, east, north]` in WGS84 degrees. */
  bbox: [number, number, number, number];
  /** Preferred MVT zoom. Defaults to 12 and decreases when the tile cap requires it. */
  zoom?: number;
  /** Maximum PMTiles tiles to inspect. Defaults to 512. */
  maxTiles?: number;
  /** Maximum matching features returned. Defaults to 50,000. */
  maxFeatures?: number;
  /** Optional polygon filter applied before features are returned. */
  filterGeometry?: Geometry | FeatureCollection;
  /**
   * Spatial predicate for `filterGeometry`. Defaults to `intersects`.
   * `centroid-within` uses the arithmetic mean of geometry vertices.
   */
  filterMode?: "centroid-within" | "intersects";
  /** Optional request cancellation signal. */
  signal?: AbortSignal;
}

/** Result of a bounded Overture Maps PMTiles feature query. */
export interface GeoLibreOvertureQueryResult {
  data: FeatureCollection;
  release: string;
  theme: GeoLibreOvertureTheme;
  sourceLayer: string;
  zoom: number;
  /** Number of PMTiles tile lookups completed before the query stopped. */
  tilesRead: number;
  /** Number of matching features included in `data`. */
  matchedFeatureCount: number;
  /** Whether at least one additional match was excluded by `maxFeatures`. */
  truncated: boolean;
}

/** Renderers the raster control can decode a COG with. */
export type GeoLibreCogRenderEngine = "maplibre-gl-raster" | "cog-tiler-wasm" | "titiler";

/**
 * Options for {@link GeoLibreAppAPI.addCogLayer}: a native Cloud-Optimized
 * GeoTIFF layer read directly from a URL and rendered client-side, with band
 * selection, rescale, colormap, and nodata handling exposed in the Style/raster
 * panel. All fields are optional; the renderer infers sensible defaults from
 * the GeoTIFF when they are omitted.
 */
export interface GeoLibreCogLayerOptions {
  /**
   * Renderer that decodes this COG. WASM is globe-compatible; the GPU renderer
   * requires Mercator. Unlike the other options here this is **not** per layer:
   * the raster control holds one engine for every raster it manages, so naming
   * one re-renders the rasters already on the map too. Pass `"auto"` to leave
   * whatever the control is already on alone.
   */
  engine?: GeoLibreCogRenderEngine | "auto";
  /** Band selection, e.g. `"1"` (single band) or `"1,2,3"` (RGB). */
  bands?: string;
  /**
   * Named colormap applied to a single-band COG (e.g. `"terrain"`,
   * `"viridis"`). Deliberately typed as a loose `string` so external JS
   * plugins are not forced to import the renderer's internal colormap union;
   * an unrecognized name falls back to the renderer default rather than
   * erroring.
   */
  colormap?: string;
  /** Lower bound of the value range mapped to the colormap/contrast stretch. */
  rescaleMin?: number;
  /** Upper bound of the value range mapped to the colormap/contrast stretch. */
  rescaleMax?: number;
  /** Pixel value rendered as transparent (overrides the file's NoData tag). */
  nodata?: number;
  /** Initial opacity in [0, 1] (default 1). */
  opacity?: number;
  /** Insert the new layer directly beneath the layer with this id. */
  beforeLayerId?: string;
  /**
   * Fit the map to the COG once it loads (defaults to the project's "Zoom to
   * newly added layers" map preference). Pass `false` for a global layer,
   * where fitting would throw away the user's view.
   */
  zoomTo?: boolean;
}

/**
 * Options for {@link GeoLibreAppAPI.addIcebergLayer}: an Iceberg table read through the host's
 * DuckDB `iceberg` reader and added as a vector layer.
 */
export interface GeoLibreIcebergLayerOptions {
  /** Name shown in the Layers panel. Defaults to the table name derived from the URL. */
  name?: string;
  /** Maximum rows to read (default 5,000; clamped by the host). */
  rowLimit?: number;
  /**
   * Fly the map to the layer once it loads. Defaults to the project's "Zoom to newly added
   * layers" preference; an explicit value overrides it.
   */
  zoomTo?: boolean;
  /** Abandon the load: no layer is added once this aborts, and the call rejects. */
  signal?: AbortSignal;
}

/**
 * Options for {@link GeoLibreAppAPI.addPointCloudLayer}: a LAS/LAZ/COPC file or
 * an EPT dataset rendered by the host's own LiDAR layer.
 */
export interface GeoLibrePointCloudLayerOptions {
  /**
   * Name shown in the Layers panel. Defaults to the file name in the URL, or to
   * {@link fileName} for a `File` or bytes.
   */
  name?: string;
  /**
   * File name the loader sees for a `File` or bytes source; its extension picks
   * the loader (`.las`, `.laz`, and `.copc.laz`, which streams by octree node).
   * Required for bytes. Defaults to the `File`'s own name. Ignored for a URL.
   */
  fileName?: string;
  /** Fly the map to the point cloud once it loads (default `true`). */
  zoomTo?: boolean;
}

/**
 * Options for {@link GeoLibreAppAPI.addZarrLayer}: a Zarr store rendered by the
 * host's own `@carbonplan/zarr-layer` instance, mirrored into the Layers panel.
 *
 * Symmetric to {@link GeoLibreCogLayerOptions}, with the addition of
 * `crs`/`proj4`: the renderer reprojects on the GPU, so a store on a projected
 * national grid lands in the right place instead of being read as WGS84.
 */
export interface GeoLibreZarrLayerOptions {
  /**
   * Array/variable to render (e.g. `"tmax"`). Required: neither GeoLibre nor
   * the renderer guesses which array of a store to draw.
   */
  variable: string;
  /**
   * Slice of each non-spatial dimension: `{ time: { selected: 0, type: "index" } }`
   * by array position, or a coordinate value such as `{ band: "prec" }`.
   */
  selector?: ZarrLayerSelector;
  /** Color limits `[min, max]` mapped to the colormap. */
  clim?: [number, number];
  /**
   * A named GeoLibre ramp (e.g. `"viridis"`) or an explicit list of hex colors.
   * Typed loosely like {@link GeoLibreCogLayerOptions.colormap}: an
   * unrecognized name falls back to the default ramp rather than erroring.
   */
  colormap?: string | string[];
  /** Initial opacity in [0, 1] (default: the renderer's default). */
  opacity?: number;
  /** Zarr metadata version. Omit to let the renderer detect it. */
  zarrVersion?: 2 | 3;
  /** CRS of the store, e.g. `"EPSG:32633"`. */
  crs?: string;
  /** proj4 definition string, for a CRS the renderer has no built-in for. */
  proj4?: string;
  /** Explicit spatial bounds `[xMin, yMin, xMax, yMax]` in the store's CRS. */
  bounds?: [number, number, number, number];
  /** Override the spatial dimension names when they are not lat/lon. */
  spatialDimensions?: { lat?: string; lon?: string };
  /** Request headers for an authenticated store. Not supported with `icechunk`. */
  headers?: Record<string, string>;
  /**
   * Read the URL as an Icechunk repository rather than a plain Zarr store,
   * on `branch` (default `"main"`). The layer saves, restores and binds to the
   * Time Slider as a repository added from the STAC Catalogs panel does.
   */
  icechunk?: { branch?: string };
  /** Insert the new layer directly beneath the layer with this id. */
  beforeLayerId?: string;
}

// The query surface of `GeoLibreAppAPI.queryZarrLayer`, aliased from the
// renderer's own types so a plugin can annotate its calls without adding
// @carbonplan/zarr-layer as a dependency of its own — and so a change to the
// renderer's contract fails the host build rather than drifting silently.

/** A WGS84 `Point` (click-to-value) or `Polygon`/`MultiPolygon` (region stats). */
export type GeoLibreZarrQueryGeometry = ZarrQueryGeometry;
/**
 * Dimensions to read instead of the layer's current selector. Accepts a list per
 * dimension (e.g. `{ month: [1, 7] }`), which nests the returned values by that
 * dimension's values.
 */
export type GeoLibreZarrQuerySelector = ZarrSelector;
/** `signal` to cancel the read; `includeSpatialCoordinates` (default true). */
export type GeoLibreZarrQueryOptions = ZarrQueryOptions;
/**
 * `{ [variable]: values, dimensions, coordinates }`, where `coordinates` are in
 * the store's **source** CRS, not WGS84.
 */
export type GeoLibreZarrQueryResult = ZarrQueryResult;

/**
 * Describes the file-type filter shown by the host's save/open dialog so
 * plugins can label exports/imports (e.g. JSON, GeoJSON, CSV) without knowing
 * whether they run under Tauri or in a browser.
 */
export interface GeoLibreFileDialogOptions {
  /** Human-readable file-type label, e.g. "Bookmarks" or "GeoJSON". */
  description?: string;
  /** Allowed extensions without the leading dot, e.g. ["json"]. */
  extensions?: string[];
  /** MIME type used for the browser download blob. */
  mimeType?: string;
  /**
   * For {@link GeoLibreAppAPI.exportTextFile}: when true, ask the user for a
   * file name first in browsers that cannot show a native save picker (Firefox,
   * Safari), where the export would otherwise download under a fixed name. Has
   * no effect under Tauri or in browsers with the File System Access picker,
   * which already let the user choose the name.
   */
  promptName?: boolean;
}

/** Options for {@link GeoLibreAppAPI.startMapRecording}. */
export interface GeoLibreMapRecordingOptions {
  /** Frames per second, 10 to 60. Default 30. */
  fps?: number;
  /** A title burned into the video. */
  title?: string;
  /** A subtitle or data source burned into the video, under the title. */
  caption?: string;
  /** The recording stops by itself after this many seconds, 1 to 120. Default 60. */
  maxSeconds?: number;
}

/** A finished map recording. */
export interface GeoLibreMapRecording {
  blob: Blob;
  mimeType: string;
  extension: "mp4" | "webm";
}

/** A running map recording (see {@link GeoLibreAppAPI.startMapRecording}). */
export interface GeoLibreMapRecordingHandle {
  /** End the recording and get it. Also works after it has ended by itself. */
  stop: () => Promise<GeoLibreMapRecording>;
  /** Settles when the recording ends, whatever ended it, with the same result as `stop()`. */
  finished: Promise<GeoLibreMapRecording>;
}

/** The Time Slider's position, as plain values (see {@link GeoLibreAppAPI.getTimelineState}). */
export interface GeoLibreTimelineState {
  /** The marker position. */
  time: Date;
  /** Inclusive start of the range. */
  start: Date;
  /** Inclusive end of the range. */
  end: Date;
  /** Whether playback is running. */
  playing: boolean;
  /** The active step unit: "second", "minute", "hour", "day", "month" or "year". */
  granularity: string;
}

/**
 * GeoLibre's own deck.gl modules, handed to a plugin via
 * {@link GeoLibreAppAPI.getDeckGL}. Lets an external plugin render deck.gl
 * layers using the host's single deck.gl instance instead of bundling its own.
 */
export interface GeoLibreDeckGL {
  /** `@deck.gl/core` (Deck, the Layer base classes, view/state helpers). */
  core: typeof import("@deck.gl/core");
  /** `@deck.gl/layers` (ArcLayer, ScatterplotLayer, GeoJsonLayer, ...). */
  layers: typeof import("@deck.gl/layers");
  /** `@deck.gl/aggregation-layers` (HexagonLayer, HeatmapLayer, GridLayer, ScreenGridLayer, ContourLayer). */
  aggregationLayers: typeof import("@deck.gl/aggregation-layers");
  /** `@deck.gl/geo-layers` (TileLayer, H3HexagonLayer, S2Layer, ...). */
  geoLayers: typeof import("@deck.gl/geo-layers");
  /** `@deck.gl/mesh-layers` (SimpleMeshLayer, ScenegraphLayer). */
  meshLayers: typeof import("@deck.gl/mesh-layers");
  /** `@deck.gl/mapbox` - use `mapbox.MapboxOverlay` for interleaved MapLibre rendering. */
  mapbox: typeof import("@deck.gl/mapbox");
}

/**
 * A vector file picked through {@link GeoLibreAppAPI.pickVectorFilesWithSidecars},
 * with any shapefile sidecars the host found alongside it.
 */
export interface GeoLibrePickedVectorFile {
  /** The main vector file (the `.shp` for a shapefile). */
  file: File;
  /**
   * Shapefile sidecar files (`.shx`, `.dbf`, `.prj`, `.cpg`) discovered next to
   * a `.shp`; empty for any other format. Pass these to a vector control's
   * `addData(file, { companionFiles })` so a loose `.shp` loads as one layer.
   */
  companionFiles: File[];
  /**
   * Absolute filesystem path the main file was read from, so the Add Vector
   * Layer panel can persist it (`addData(file, { sourcePath })`) and re-read the
   * file when a saved project reopens.
   */
  sourcePath?: string;
  /**
   * FeatureCollection materialized by a desktop host's native vector reader.
   * When present, the Add Vector Layer bridge can load it as GeoJSON while
   * still persisting {@link sourcePath} for project restore.
   */
  nativeData?: FeatureCollection;
  /** Recorded CRS transformation details when native vector loading reprojected the file. */
  crsTransform?: CrsTransformMetadataRecord;
  /** Optional pre-selected GeoPackage table names when chosen prior to CRS confirmation. */
  sourceLayers?: string[];
  /** Per-table CRS transformation records (keyed by lowercase table name) for multi-table containers. */
  crsTransformByTable?: Record<string, CrsTransformMetadataRecord>;
}

export interface GeoLibreLayerSummary {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  opacity: number;
}

/**
 * A Layers-panel group (folder) as plugins see it. `parentId` is the enclosing
 * group's id, or `null` for a group at the panel root, so the array a host
 * returns describes the whole folder tree and not just its top level.
 */
export interface GeoLibreLayerGroupSummary {
  id: string;
  name: string;
  parentId: string | null;
  visible: boolean;
  opacity: number;
  collapsed: boolean;
}

export interface GeoLibreRasterWindowOptions {
  bounds: [number, number, number, number];
  width?: number;
  height?: number;
  band?: number;
  signal?: AbortSignal;
}

export interface GeoLibreRasterWindowReading {
  values: number[];
  width: number;
  height: number;
  band: number;
  nodata: number | null;
  overviewLevel: number;
}

export interface GeoLibreSelection {
  layerId: string | null;
  features: Feature<Geometry | null>[];
}

/** The host tool currently owning map clicks, or null for ordinary map interaction. */
export type GeoLibreActiveMapTool = "identify" | "feature-selection" | "geo-editor" | null;

/** A GeoEditor session starting or ending, for {@link GeoLibreAppAPI.onEditSessionChange}. */
export type GeoLibreEditSessionChange =
  | {
      /** The layer the session edits. */
      layerId: string;
      state: "started";
    }
  | {
      /** The layer the session edited. */
      layerId: string;
      state: "ended";
      /**
       * True when the edits were saved to the layer; false when the session
       * was cancelled, or ended because its layer was removed.
       */
      saved: boolean;
    };

/**
 * Why {@link GeoLibreAppAPI.authorizeInPopup} ended without a code, as the
 * `reason` of the error it rejects with.
 */
export type GeoLibreOAuthFailure =
  | "invalid-request"
  | "popup-blocked"
  | "already-pending"
  | "access-denied"
  | "invalid-callback"
  | "cancelled"
  | "timeout"
  | "restart-required"
  | "launch-failed";

/** A lightweight assistant tool for standalone plugins. No runtime SDK import is needed.
 * JSON Schema describes input to the model but does NOT validate it at runtime.
 * The callback must validate its own input. Return JSON-serializable data;
 * undefined is converted to null and thrown errors become tool error results.
 */
export interface AssistantToolSpec {
  name: string;
  description: string;
  inputSchema?: JSONSchema;
  callback: (input: unknown, context?: AssistantToolCallContext) => unknown | Promise<unknown>;
}

/** Per-call context handed to an {@link AssistantToolSpec} callback. */
export interface AssistantToolCallContext {
  /** Aborts when the user stops the assistant. Pass it to `fetch` or check
   * `signal.aborted` between steps so a long-running tool returns promptly.
   */
  signal: AbortSignal;
}

/** Options for {@link GeoLibreAppAPI.downloadRemoteFile}. */
interface GeoLibreRemoteDownloadBaseOptions {
  /**
   * Request headers: only `Authorization`, `Cookie` and `Accept`, which are
   * sent to the first host only, and only over HTTPS. Others are rejected.
   */
  headers?: Record<string, string>;
  /** Suggested file name (sanitized by the host). */
  fileName: string;
  signal?: AbortSignal;
  /** Bytes received so far, and the total when the server sent a length. */
  onProgress?: (received: number, total: number | null) => void;
}

/**
 * Options for {@link GeoLibreAppAPI.downloadRemoteFile}: `"save"` asks where
 * to save the file, `"memory"` returns its bytes, and `"folder"` writes it into
 * the folder `folderId` names (see {@link GeoLibreAppAPI.pickDownloadFolder})
 * without asking, never replacing a file already there.
 */
export type GeoLibreRemoteDownloadOptions = GeoLibreRemoteDownloadBaseOptions &
  ({ target: "save" | "memory"; folderId?: never } | { target: "folder"; folderId: string });

/** A folder picked with {@link GeoLibreAppAPI.pickDownloadFolder}. */
export interface GeoLibreDownloadFolder {
  /** Opaque id passed back as `folderId`. */
  id: string;
  /** The folder's path, for display. */
  path: string;
}

/** What {@link GeoLibreAppAPI.downloadRemoteFile} resolves with. */
export interface GeoLibreRemoteDownloadResult {
  /** Where a saved file landed; null for a memory download. */
  path: string | null;
  size: number;
  /** The bytes of a memory download; null for a saved file. */
  data: ArrayBuffer | null;
}

/** What {@link GeoLibreAppAPI.writeFileToFolder} resolves with. */
export interface GeoLibreWriteFileResult {
  /** Where the file landed on disk. */
  path: string;
  /** Size of the written file in bytes. */
  size: number;
}

/**
 * Where `app.credentials` keeps values: the OS credential store on desktop/native,
 * browser localStorage on the web by default, or memory only for the current page
 * session when browser session-only credential storage is selected.
 */
export type GeoLibreCredentialLocation = "keychain" | "browser" | "session";

export interface GeoLibrePluginCredentials {
  /** The saved value for `name`, or "" when none. Synchronous. */
  get(name: string): string;
  /**
   * Saves `value` under `name`; "" deletes. Returns true when the value is
   * persisted (desktop: queued for the keychain; web: written to localStorage),
   * false when it lasts only for this session (including browser session-only
   * mode or a failed write). Throws TypeError for an invalid name.
   */
  set(name: string, value: string): boolean;
  /** Where values are kept, for storage-accurate UI copy. */
  location(): GeoLibreCredentialLocation;
}

export interface GeoLibreAppAPI {
  /**
   * The semantic version of the GeoLibre plugin API provided by this host
   * (for example `"1.0.0"`), independent of the GeoLibre application version.
   * Typed optional for compatibility with older hosts.
   */
  getPluginApiVersion?: () => string;
  /** Replace this plugin's declared URL parameters, removing omitted names.
   * Other plugins' parameters and host parameters are preserved. Web only;
   * inactive or stale plugin instances cannot write. Older hosts may omit it.
   */
  setUrlParameters?: (params: URLSearchParams) => void;

  /** Register an SDK Tool. The host scopes ownership to the calling plugin.
   * Returns a disposer; the host also removes tools on plugin deactivation.
   */
  registerAssistantTool?: (tool: Tool, ownerPluginId?: string) => () => void;
  /** Register a plain JSON Schema tool without importing the agent SDK.
   * See AssistantToolSpec for input validation and return-value requirements.
   */
  registerAssistantToolSpec?: (spec: AssistantToolSpec, ownerPluginId?: string) => () => void;
  /** Append guidance text to the assistant's system prompt while the plugin is
   * active, e.g. when to call the plugin's tools instead of run_sql. The host
   * scopes ownership to the calling plugin, removes the text on deactivation,
   * and refreshes the assistant before its next prompt. Returns a disposer.
   */
  registerAssistantGuidance?: (text: string, ownerPluginId?: string) => () => void;

  setBasemap: (styleUrl: string) => void;
  addGeoJsonLayer: (name: string, data: FeatureCollection, sourcePath?: string) => string;
  /**
   * Replace a GeoJSON layer's features, keeping its id, name, place in the
   * layer order, group, style and visibility, the way saving a GeoEditor
   * session or refreshing a layer does. For a plugin that shows data held
   * elsewhere and needs to show its current version, without removing and
   * re-adding the layer. Returns false, changing nothing, when there is no
   * GeoJSON layer with that id or the layer is being edited in the GeoEditor.
   * Typed optional for forward-compatibility with host variants, so call it
   * with optional chaining.
   */
  updateGeoJsonLayer?: (layerId: string, data: FeatureCollection) => boolean;
  /**
   * Remove a layer, as the Layers panel's remove action does: references to it
   * (selection, legend, panes) are cleared, and a GeoEditor session on it is
   * ended without saving. Does nothing when there is no layer with that id.
   * Typed optional for forward-compatibility with host variants, so call it
   * with optional chaining.
   */
  removeLayer?: (layerId: string) => void;
  listLayers?: () => GeoLibreLayerSummary[];
  getLayerFeatures?: (layerId: string) => Feature<Geometry | null>[];
  /**
   * Apply a style written in another format to a layer, like the Layers
   * panel's "Import style": an OGC SLD, a QGIS QML, an ArcGIS Pro layer file
   * (`.lyrx`) or a Mapbox GL style JSON, detected from the content. The style
   * is merged over the layer's current one and saved with the project; a
   * `.lyrx` symbol is a whole symbol, so it also switches off the layer's
   * dash, blur, line decorations, fill pattern, inverted fill, icon marker,
   * heat map or cluster renderer and proportional sizing, and resets outline
   * transparency, widths and circle radius to GeoLibre's defaults where the
   * file does not set them (see `docs/plugin-api.md`). Only
   * GeoJSON and vector-tile layers take a style, as in the Layers panel; any
   * other layer is left untouched with `reason: "unsupported-layer"`. Accepts
   * any such layer id, not only the plugin's own; throws for an unknown id.
   *
   * Lets a plugin that adds features from a web service dress them as the
   * service does, e.g. with the SLD a GeoServer returns for WMS `GetStyles`.
   */
  importLayerStyle?: (layerId: string, text: string) => GeoLibreImportLayerStyleResult;
  /**
   * Show or hide a layer, like the Layers panel's eye button: the store is updated,
   * so the panel and the map stay in step. Throws for an unknown layer id.
   */
  setLayerVisibility?: (layerId: string, visible: boolean) => void;
  getSelectedFeatures?: () => Feature<Geometry | null>[];
  getSelectedLayerId?: () => string | null;
  readRasterWindow?: (
    layerId: string,
    options: GeoLibreRasterWindowOptions,
  ) => Promise<GeoLibreRasterWindowReading | null>;
  getDrawnFeatures?: () => Feature<Geometry | null>[];
  onSelectionChange?: (callback: (selection: GeoLibreSelection) => void) => () => void;
  /**
   * Live, renderer-independent click-tool state, not a project snapshot.
   * Feature selection takes precedence while its gesture owns map clicks, then
   * Identify, then the GeoEditor (active while its plugin is on). Plugins can
   * skip their own click/hover handling while a tool is active.
   */
  getActiveMapTool?: () => GeoLibreActiveMapTool;
  /**
   * Subscribe to changes of the effective tool (not Identify target changes).
   * Does not call back immediately; read {@link getActiveMapTool} for the
   * initial value. Call the returned unsubscribe function on deactivation.
   */
  onActiveMapToolChange?: (callback: (tool: GeoLibreActiveMapTool) => void) => () => void;
  /**
   * The layer open in a GeoEditor session, or null when none is. Typed optional
   * for forward-compatibility with host variants, so call it with optional
   * chaining.
   */
  getEditSessionLayerId?: () => string | null;
  /**
   * Subscribe to GeoEditor sessions starting and ending, for a plugin that acts
   * when the user finishes editing its layer (offering to sync the changes, for
   * example). Switching layers reports the old session's end, then the new
   * one's start. Does not call back immediately; read
   * {@link getEditSessionLayerId} for the current session. Call the returned
   * unsubscribe function on deactivation. Typed optional for
   * forward-compatibility with host variants, so call it with optional chaining.
   */
  onEditSessionChange?: (callback: (change: GeoLibreEditSessionChange) => void) => () => void;
  /**
   * Open a GeoEditor session on a layer, as the layer's Edit geometry action
   * does, activating the GeoEditor if it is off. An open session on another
   * layer is saved first. Resolves true once the session is open (or already
   * was), or false when it cannot start: an unsupported renderer, a layer that
   * isn't an editable vector layer, or the GeoEditor failing to activate.
   * Typed optional for forward-compatibility with host variants, so call it
   * with optional chaining.
   */
  startEditSession?: (layerId: string) => Promise<boolean>;
  /**
   * Add a native XYZ raster tile layer from a tile URL template (with
   * `{x}`/`{y}`/`{z}` placeholders) and return its layer id. Unlike calling
   * `getMap().addSource()/addLayer()` directly, the layer appears in the Layers
   * panel with full opacity/reorder/styling support and persists with the
   * project, matching {@link addGeoJsonLayer} for vector data. Typed optional
   * for forward-compatibility with host variants, so call it with optional
   * chaining.
   */
  addTileLayer?: (name: string, url: string, options?: GeoLibreTileLayerOptions) => string;
  /**
   * Add a native WMTS raster tile layer from a WMTS tile URL template and return
   * its layer id. Behaves like {@link addTileLayer} (the layer is a first-class
   * panel entry that persists with the project); the separate name keeps WMTS
   * layers labelled distinctly. Typed optional for forward-compatibility, so
   * call it with optional chaining.
   */
  addWmtsLayer?: (name: string, url: string, options?: GeoLibreTileLayerOptions) => string;
  /**
   * Add a vector tile (MVT) layer and return its layer id. `url` is a tile URL
   * template with `{z}`/`{x}`/`{y}` placeholders, or a TileJSON URL. The layer
   * is the same as one added from Add Data → OGC Vector Tiles: it appears in
   * the Layers panel, takes the Style panel's controls (the attribute list and
   * geometry type are read from the tiles), and persists with the project.
   * Throws on a non-HTTP(S) URL, missing source layers, or an invalid extent or
   * zoom range. Typed optional for forward-compatibility, so call it with
   * optional chaining.
   */
  addVectorTileLayer?: (
    name: string,
    url: string,
    options: GeoLibreVectorTileLayerOptions,
  ) => string;
  /**
   * Add a layer drawing a remote PMTiles archive, vector or raster, read with
   * HTTP range requests, and return a promise for its id. The layer is the
   * kind Add Data → PMTiles adds: it appears in the Layers panel, takes the
   * Style panel's controls, and persists with the project. It is one layer
   * however many source layers it draws. A relative URL is resolved against
   * the page and the result must be HTTP(S). Use an absolute URL for remote
   * archives on desktop. Rejects URLs with a username or password and unreadable
   * archives. If the archive metadata lists source layers, explicit names must
   * match that list. Otherwise, supply the source layer names for vector archives.
   * Typed optional for forward compatibility, so call it with optional chaining.
   */
  addPMTilesLayer?: (
    name: string,
    url: string,
    options?: GeoLibrePMTilesLayerOptions,
  ) => Promise<string>;
  /**
   * Send headers with a tile layer's tile and TileJSON requests (any layer with
   * a tile URL or TileJSON URL, from {@link addVectorTileLayer},
   * {@link addTileLayer}, or Add Data), or with a remote PMTiles archive's
   * range requests (from {@link addPMTilesLayer} or Add Data), replacing those
   * set before; `null` stops sending them. Use it to refresh a token without
   * reloading the layer: the next request carries the new value. Headers are
   * held in memory, never saved with the project, and dropped when another
   * project opens. Only MapLibre maps send them with tile and TileJSON
   * requests; MapLibre, Cesium and ArcGIS all send them with PMTiles reads.
   * Returns false when there is no such layer or it has no tile URL or remote
   * archive; throws on an invalid header. Typed optional for
   * forward-compatibility, so call it with optional chaining.
   */
  setLayerRequestHeaders?: (layerId: string, headers: Record<string, string> | null) => boolean;
  /**
   * Send headers with every tile and TileJSON request, and every remote
   * PMTiles archive read, whose URL starts with `urlPrefix`, replacing those
   * set for that prefix before; `null` stops sending them. For a source the
   * plugin adds to the map itself with {@link getMap} and does not mirror into
   * the layer store, which has no layer for {@link setLayerRequestHeaders} to
   * name. `urlPrefix` needs a fixed host and the start of a path (a tile
   * template is cut at its first `{`). Headers are held in memory and never
   * saved; they stay until the plugin clears them, so clear them in
   * `deactivate`. Only MapLibre maps send them with tile and TileJSON
   * requests; PMTiles reads carry them on every renderer but Mapbox, which
   * reads a vector archive itself. Throws on an unscoped prefix or an invalid
   * header. Typed optional for forward-compatibility, so call it with
   * optional chaining.
   */
  setUrlRequestHeaders?: (urlPrefix: string, headers: Record<string, string> | null) => void;
  /**
   * Set a layer's capability flags, such as `{ export: false }`. Each call
   * replaces the flags set before, so pass every flag you want to keep; an unset
   * flag goes back to the default for the layer's source. Only the boolean capability flags
   * are accepted (never a server saved-view reference). Capabilities limit what
   * the UI offers; they are not access control. Saved with the project. Returns
   * false when there is no layer with that id. Typed optional for
   * forward-compatibility, so call it with optional chaining.
   */
  setLayerCapabilities?: (layerId: string, capabilities: Partial<LayerCapabilityFlags>) => boolean;
  /**
   * Set or clear (`null`) a layer's popup, as the Popup section of the Style
   * panel does. Saved with the project. Returns false when there is no layer
   * with that id. Typed optional for forward-compatibility, so call it with
   * optional chaining.
   */
  setLayerPopup?: (layerId: string, popup: LayerPopupConfig | null) => boolean;
  /**
   * Copies of the Layer Library's entries: the deployment's first, then the
   * user's. Resolves once the deployment's bundle has loaded or failed. Typed
   * optional for forward-compatibility, so call it with optional chaining.
   */
  listLayerLibrary?: () => Promise<GeoLibreLayerLibraryItem[]>;
  /**
   * Add the Layer Library entry with this id to the map, as the Browser panel
   * does, and resolve with the new layer's id. Rejects on an unknown id, or on
   * an entry whose features live only in a local file. Typed optional for
   * forward-compatibility, so call it with optional chaining.
   */
  addLayerFromLibrary?: (
    entryId: string,
    options?: GeoLibreAddLayerFromLibraryOptions,
  ) => Promise<string>;
  /**
   * Add a native WMS raster layer and return its layer id. The host builds the
   * GetMap tile URL from {@link GeoLibreWmsLayerOptions.url} and
   * {@link GeoLibreWmsLayerOptions.layers}, so the plugin supplies the request
   * parameters rather than a tile URL template. The layer persists with the
   * project like {@link addTileLayer}. Typed optional for
   * forward-compatibility, so call it with optional chaining.
   */
  addWmsLayer?: (name: string, options: GeoLibreWmsLayerOptions) => string;
  /**
   * Fetch a WFS feature type through the host's GeoJSON/GML parser and native
   * HTTP transport where available. The layer persists as a WFS request and
   * reloads its features when the project is reopened. Rejects on fetch or
   * parsing failure and when the service returns no features.
   */
  addWfsLayer?: (name: string, options: GeoLibreWfsLayerOptions) => Promise<string>;
  /**
   * Add a native Cloud-Optimized GeoTIFF (COG) layer read directly from a URL
   * and rendered client-side, returning a promise for the new layer's id.
   * Unlike {@link addTileLayer} (which expects pre-rendered XYZ tiles), this
   * loads the GeoTIFF itself and exposes band/rescale/colormap/nodata controls,
   * matching the host's own COG raster layers. The layer appears in the Layers
   * panel and persists with the project. Resolves once the layer is registered;
   * rejects if the COG cannot be loaded. Typed optional for
   * forward-compatibility, so call it with optional chaining.
   */
  addCogLayer?: (name: string, url: string, options?: GeoLibreCogLayerOptions) => Promise<string>;
  /**
   * Change the host's control-wide COG renderer and re-render existing COG
   * layers. Typed optional for forward compatibility with hosts that expose
   * {@link addCogLayer} but not runtime engine switching.
   */
  setCogRenderEngine?: (engine: GeoLibreCogRenderEngine) => Promise<void>;
  /**
   * Add a Zarr layer rendered by the **host's own** `@carbonplan/zarr-layer`
   * instance, returning a promise for the new layer's id. The Zarr counterpart
   * of {@link addCogLayer}: it reads the store directly (Zarr v2/v3 over HTTP),
   * reprojects on the GPU when `crs`/`proj4` is given, and mirrors
   * the layer into the Layers panel with working visibility, opacity, ordering,
   * and removal.
   *
   * Prefer this over bundling `@carbonplan/zarr-layer` in the plugin and adding
   * a raw MapLibre custom layer: a second copy ships a duplicate numcodecs WASM
   * payload, and a custom layer added that way has no MapLibre paint properties
   * for the Style panel to drive.
   *
   * Resolves once the layer is registered; rejects if `variable` is missing or
   * the store cannot be read. Typed optional for forward-compatibility, so call
   * it with optional chaining.
   */
  addZarrLayer?: (name: string, url: string, options: GeoLibreZarrLayerOptions) => Promise<string>;
  /**
   * Re-select the non-spatial dimensions of a layer added by
   * {@link addZarrLayer}, e.g. to drive a plugin's own time slider with
   * `{ time: { selected: n, type: "index" } }`. The renderer keeps its fetched
   * chunks, so this is much cheaper than removing and re-adding the layer.
   * Resolves to false when there is no live Zarr layer with that id.
   */
  setZarrLayerSelector?: (layerId: string, selector: ZarrLayerSelector) => Promise<boolean>;
  /**
   * Read the values of a layer added by {@link addZarrLayer} under a GeoJSON
   * geometry: a `Point` for click-to-value (Identify), a `Polygon` /
   * `MultiPolygon` for region statistics. The read counterpart of
   * {@link setZarrLayerSelector}.
   *
   * The host's renderer already holds the store's grid, so it does the CRS
   * reprojection and fill-value masking: pass a WGS84 `[lng, lat]` straight from
   * a map click rather than reading the store again with your own zarrita
   * point-read. Note the returned `coordinates` are in the store's **source**
   * CRS, not WGS84.
   *
   * Pass `selector` to read a slice other than the one on screen (e.g. another
   * `time`) — the layer keeps rendering the slice it is on, so a readout does not
   * disturb the map — and `options.signal` to cancel a query the user has moved
   * past. Values come back empty — not an error — for a geometry outside the
   * store's grid, or for a layer whose first chunks have not loaded yet; an
   * aborted query rejects. Resolves to null when there is no live Zarr layer
   * with that id.
   *
   * Typed optional for forward-compatibility, so call it with optional chaining.
   */
  queryZarrLayer?: (
    layerId: string,
    geometry: GeoLibreZarrQueryGeometry,
    selector?: GeoLibreZarrQuerySelector,
    options?: GeoLibreZarrQueryOptions,
  ) => Promise<GeoLibreZarrQueryResult | null>;
  /**
   * Declare that a layer's time is an **internal dimension** the Time Slider can
   * drive, by registering a {@link TemporalLayerAdapter} for it. This is the
   * third kind of temporal layer, alongside a vector layer filtered by a
   * timestamp property and a raster time series of dated sources: the layer is
   * one store and the timeline picks a slice inside it.
   *
   * Use it for a plugin's **own** custom layer (a data cube it renders itself, a
   * frame animation). A Zarr layer added through {@link addZarrLayer} already
   * registers one for its `time` axis, so it needs no call here.
   *
   * Registering makes the layer *bindable* — the Layers panel's "Bind to Time
   * Slider" action appears for it. Pass `{ bind: true }` to bind it right away
   * and open the dock, which is usually what a plugin that just loaded a cube
   * wants. Call the returned function (or remove the layer) to unregister.
   *
   * Typed optional for forward-compatibility, so call it with optional chaining.
   */
  registerTemporalLayer?: (
    layerId: string,
    adapter: TemporalLayerAdapter,
    options?: { bind?: boolean },
  ) => () => void;
  /**
   * Drop a layer's temporal adapter registered with
   * {@link registerTemporalLayer}. Removing the layer does this too.
   */
  unregisterTemporalLayer?: (layerId: string) => void;
  /**
   * The Time Slider's current position, range, granularity and play state, or
   * null while the Time Slider dock is not open. Values are plain copies; mutate
   * the timeline with {@link setTimelineTime}, {@link setTimelinePlaying},
   * {@link setTimelineRange} and {@link setTimelineGranularity}.
   * Typed optional for forward-compatibility, so call it with optional chaining.
   */
  getTimelineState?: () => GeoLibreTimelineState | null;
  /**
   * Follow the Time Slider: `listener` is called after every change of marker,
   * range, granularity or play state (once per change, including each playback
   * step) while the dock is open, and again with the new state whenever the
   * dock opens or is replaced (for example on a project load). Dock edits that
   * leave those values alone (speed, theme, panel layout) do not call it.
   * Returns an unsubscribe function; the host also drops the subscription when
   * the plugin deactivates. Subscribing does not open the dock and does not
   * call the listener; read {@link getTimelineState} for the initial value.
   * Typed optional for forward-compatibility.
   */
  onTimelineChange?: (listener: (state: GeoLibreTimelineState) => void) => () => void;
  /**
   * Move the Time Slider marker to `time`, clamped to the range and snapped to
   * the nearest step. Returns false, changing nothing, when the dock is not open
   * or `time` is not a valid date. Does not open the dock. Typed optional for
   * forward-compatibility.
   */
  setTimelineTime?: (time: Date) => boolean;
  /**
   * Start (`true`) or pause (`false`) Time Slider playback. Returns false when
   * the dock is not open. Does not open the dock. Typed optional for
   * forward-compatibility.
   */
  setTimelinePlaying?: (playing: boolean) => boolean;
  /**
   * Set the Time Slider's range, and optionally its step unit and size, for
   * example to step sub-hour data. `granularity` defaults to a unit derived from
   * the span ("second" below 5 minutes, "minute" below 2 hours, then "hour",
   * "day", "month", "year"); the dock offers it if it does not yet. `interval`
   * is a positive integer number of units per step.
   *
   * The range is held for your plugin: the dock does not recompute it from
   * bound layers or time-overlay frames until you call
   * {@link clearTimelineRange}, another plugin calls this, or your plugin
   * deactivates; then the previous range returns and bound layers apply again.
   * Fires {@link onTimelineChange} like any other change. Returns false,
   * changing nothing, when the dock is not open, after deactivation, or when the
   * request is invalid (bad date, `start` not before `end`, unknown unit,
   * non-integer `interval`). Does not open the dock. Typed optional for
   * forward-compatibility.
   */
  setTimelineRange?: (range: {
    start: Date;
    end: Date;
    granularity?: "second" | "minute" | "hour" | "day" | "month" | "year";
    interval?: number;
  }) => boolean;
  /**
   * Release the range your plugin holds with {@link setTimelineRange}, restoring
   * the range the dock had before. Returns true when there was one to release.
   * Typed optional for forward-compatibility.
   */
  clearTimelineRange?: () => boolean;
  /**
   * Change the Time Slider's step unit ("second", "minute", "hour", "day",
   * "month" or "year"), offering it if the dock does not yet. Like a click on
   * the dock's own unit pills, the change is not held against later changes to
   * bound layers (unless a range is held with {@link setTimelineRange}). Returns
   * false when the dock is not open, after deactivation, or for an unknown unit.
   * Does not open the dock. Typed optional for forward-compatibility.
   */
  setTimelineGranularity?: (granularity: GeoLibreTimelineState["granularity"]) => boolean;
  getActiveBasemap: () => string;
  /**
   * The style layer ids the active basemap contributes, in paint order.
   *
   * The renderer-neutral counterpart to fetching {@link getActiveBasemap} and
   * reading its `layers`, for a control that needs to tell basemap layers from
   * project layers. On Mapbox the basemap is often a `mapbox://` style, which
   * `fetch` rejects outright ("URL scheme \"mapbox\" is not supported"), so a
   * control that only knows how to fetch silently loses the distinction there.
   * Empty when no 2D engine is mounted.
   */
  getBasemapLayerIds?: () => string[];
  onBasemapChange: (callback: (styleUrl: string) => void) => () => void;
  /** Current layer ids in the project, in their current order. */
  getLayers?: () => string[];
  /**
   * Subscribe to the project's layer ids, mirroring {@link onBasemapChange}
   * for layers. `callback` fires whenever a layer is added, removed, or
   * reordered anywhere in the app — including the user removing one from the
   * Layers panel, or another plugin adding one. Returns an unsubscribe
   * function.
   */
  onLayersChanged?: (callback: (layerIds: string[]) => void) => () => void;
  fetchArrayBuffer?: (url: string) => Promise<ArrayBuffer>;
  /**
   * Turn a data URL into one a plain HTTP reader (`fetch`, an `<img>`, a
   * loader) can read, the way GeoLibre's own layers do:
   *
   * - an `s3://` (or S3 HTTPS) URL in a bucket a configured S3 connection
   *   covers resolves to a **presigned** HTTPS URL, signed with that
   *   connection's credentials (access keys; on desktop also AWS profiles
   *   including SSO, the environment, and instance roles);
   * - any other `s3://` URL resolves to its public HTTPS object URL (a key
   *   with a `.` or `..` segment rejects: no URL can address it);
   * - every other URL is returned unchanged (surrounding whitespace trimmed).
   *
   * Credentials never reach the plugin, only the signed URL. Signed URLs
   * expire (in at most 12 hours, sooner with temporary credentials), so resolve
   * again when you need the URL rather than storing it, and never persist one:
   * save the `s3://` URL instead. Rejects when the bucket is covered but its
   * credentials cannot be resolved (an expired SSO session, say), or `signal`
   * aborts.
   *
   * Typed optional for forward-compatibility, so call it with optional chaining.
   */
  resolveReadableUrl?: (url: string, signal?: AbortSignal) => Promise<string>;
  /**
   * A `fetch` that runs through the desktop app's native HTTP client: any
   * method, no CORS, and a cookie jar kept for the app session. Desktop only;
   * undefined in the browser and Jupyter builds.
   *
   * Use it for a service that signs in with a session cookie. The webview runs
   * at `tauri://localhost`, so a cookie set by the service is third-party and
   * the webview drops it: the login succeeds and the next request gets a 401.
   * Cookies stay in the native jar and Set-Cookie headers are not exposed to
   * JavaScript; the jar is shared by every plugin and cleared on restart.
   * Requests to link-local and cloud-metadata addresses are refused.
   */
  nativeFetch?: typeof globalThis.fetch;
  /**
   * Read the UTF-8 text of a local file allowed for this plugin by the
   * machine-wide deployment policy (`plugins.fileAccess`). The host binds the
   * calling plugin's id, so a plugin can only read its own allowlist.
   *
   * Gated on the Rust side: only literal absolute paths listed for the plugin
   * match, path traversal and symlink escapes are rejected, reads are capped at
   * 50 MB, and per-user policy files never grant access. Desktop only.
   */
  readAllowedFile?: (path: string) => Promise<string>;
  /**
   * Download a large file through the desktop app's native HTTP: no CORS, no
   * size cap, streamed to disk rather than buffered. `target: "save"` asks the
   * user where to save it and resolves with the path; `target: "memory"`
   * resolves with the bytes (the temporary file is deleted once read). Resolves
   * null when the user cancels the save dialog. Headers go to the first host
   * only, so a bearer token is not forwarded to a redirect's presigned URL.
   * Desktop only; undefined in the browser and Jupyter builds.
   */
  downloadRemoteFile?: (
    url: string,
    options: GeoLibreRemoteDownloadOptions,
  ) => Promise<GeoLibreRemoteDownloadResult | null>;
  /**
   * Open Add Data → ICESat-2 / GEDI with a granule already loaded, so the user
   * picks beams and fields as for a local file. The buffer is handed to the
   * reader without a copy; do not reuse it.
   */
  openSpaceborneLidarGranule?: (data: ArrayBuffer, fileName: string) => void;
  /**
   * Open Add Data → ICESat-2 / GEDI on a granule read lazily from a URL rather
   * than downloaded: for ATL03 photon granules (1-7 GB), whose photons the
   * dialog reads for the map view in byte ranges. The URL must serve ranges
   * with CORS (the Earthdata relay for NASA granules); `headers` go with every
   * request (an Earthdata Login bearer token).
   */
  openSpaceborneLidarUrl?: (
    url: string,
    fileName: string,
    headers?: Record<string, string>,
  ) => void;
  /**
   * Add a point cloud as a GeoLibre LiDAR layer, the way Add Data → LiDAR does:
   * the host's LiDAR control renders it, it is listed in the Layers panel, and
   * the user styles it in the LiDAR panel. A URL may be HTTP(S) or `s3://`, and
   * point at a LAS/LAZ file, a COPC file (streamed by octree node for the
   * view), or an EPT `ept.json`; a URL layer is saved with the project and
   * re-streamed when it is reopened. A `File` or bytes source loads in memory
   * and needs a `fileName` (or the `File`'s name) ending in `.las` or `.laz`.
   *
   * Resolves with the new layer's id, which works with {@link removeLayer} and
   * the other layer methods. Rejects when the source is invalid, or the point
   * cloud cannot be read (a server without CORS for this origin, say).
   *
   * Typed optional for forward-compatibility, so call it with optional chaining.
   * To draw points the LiDAR layer does not model, render them yourself with
   * {@link getMaplibreGlLidar} or {@link getDeckGL}.
   */
  addPointCloudLayer?: (
    source: string | File | ArrayBuffer | Uint8Array,
    options?: GeoLibrePointCloudLayerOptions,
  ) => Promise<string>;
  /**
   * Add an Apache Iceberg table as a vector layer, read through the host's own Iceberg
   * reader (DuckDB `iceberg` + `spatial`) exactly like Add Data → Iceberg in table mode.
   * `url` is the table's metadata JSON (a STAC `application/vnd.apache.iceberg+json` asset).
   * Rows are capped by `rowLimit` and the layer is a snapshot, never refreshed on a timer.
   * Resolves with the new layer's id; rejects when the table cannot be read or has no
   * geometry column. Typed optional for forward-compatibility.
   */
  addIcebergLayer?: (url: string, options?: GeoLibreIcebergLayerOptions) => Promise<string>;
  /**
   * Ask the user for a folder to save several downloads into, for
   * {@link downloadRemoteFile}'s `"folder"` target. Resolves null when the user
   * cancels. Desktop only.
   */
  pickDownloadFolder?: () => Promise<GeoLibreDownloadFolder | null>;
  /**
   * Write data into a folder the user picked earlier with
   * {@link pickDownloadFolder}.
   *
   * The file name is sanitized by the host and cannot leave the picked
   * folder. If a file with the given name already exists, it is atomically
   * replaced (supporting checkpointing and incremental updates). Desktop only.
   *
   * @param folderId - The opaque id from {@link pickDownloadFolder}.
   * @param fileName - File name to write inside the folder.
   * @param data - The file content: a string, Uint8Array, ArrayBuffer, or Blob (up to 50 MiB).
   * @param options - `subfolder`: write into this folder inside the picked one,
   *   made if needed. One level only; its name gets the same checks
   *   and character encoding as `fileName`, and the returned `path` shows the
   *   name actually used. A host without this option writes to the picked
   *   folder itself, which the returned `path` also shows.
   * @returns The written file's path and size.
   */
  writeFileToFolder?: (
    folderId: string,
    fileName: string,
    data: string | Uint8Array | ArrayBuffer | Blob,
    options?: { subfolder?: string },
  ) => Promise<GeoLibreWriteFileResult>;
  /**
   * Resolve a fetchable URL for an asset shipped alongside an external
   * plugin's manifest (e.g. sample data bundled in the plugin folder). The
   * host resolves `relativePath` against the plugin's own directory.
   * `relativePath` is a raw file path, not a URL: each segment is
   * percent-encoded, so `#`, `?`, `%` and spaces stay part of the file name
   * and the URL names the same file {@link readPluginAsset} reads. Do not
   * pre-encode: pass `"data/my file.json"`, not `"data/my%20file.json"`
   * (that names a file literally called `my%20file.json`). Returns
   * null for built-in plugins, for plugins installed from the desktop
   * filesystem (which have no URL base), or when `relativePath` escapes the
   * plugin directory. `pluginId` should be the calling plugin's own id; since
   * all plugins share one JS context the host cannot verify the caller, so this
   * is a convention rather than an enforced boundary. It is not a privilege
   * boundary: the resolved URL grants no access a plugin does not already have,
   * since any plugin can fetch any same-origin URL directly.
   */
  resolvePluginAssetUrl?: (pluginId: string, relativePath: string) => string | null;
  /**
   * Read one asset file shipped inside an external plugin's own bundle, as
   * raw bytes. For plugins installed from the desktop filesystem (a zip
   * archive or a development directory) the host reads the file out of that
   * bundle; for URL-installed plugins it fetches the same asset URL
   * {@link resolvePluginAssetUrl} resolves. Resolves null when the plugin is
   * unknown or built-in, `relativePath` is absolute or escapes the plugin's
   * own bundle, or the asset does not exist. `pluginId` should be the calling
   * plugin's own id; since all plugins share one JS context the host cannot
   * verify the caller, so this is a convention rather than an enforced
   * boundary — passing another plugin's id does read that plugin's bundle.
   * Web-installed plugin
   * archives currently persist only their entry and style sources, so asset
   * reads resolve to null there.
   */
  readPluginAsset?: (pluginId: string, relativePath: string) => Promise<Uint8Array | null>;
  /**
   * Activate an installed plugin and optionally apply a partial project-state
   * patch after activation. Returns false when the plugin is unavailable,
   * refuses activation, or rejects the state.
   */
  activatePlugin?: (pluginId: string, state?: unknown) => Promise<boolean>;
  /**
   * Deactivate an installed plugin, the counterpart of {@link activatePlugin}.
   * Lets a plugin that opened another plugin's panel close it again when the
   * reason for opening it is gone — for example a plugin that bound its layer to
   * the Time Slider and has since unbound the last one.
   *
   * A plugin may not deactivate **itself**: tearing a plugin down from inside
   * its own callback would unmount the code that is still running. Such a call
   * returns false, mirroring how `activatePlugin` refuses to reactivate the
   * caller.
   *
   * Returns true when the plugin ended up inactive, false when it is unknown,
   * was not active, is the caller, or threw while unmounting.
   */
  deactivatePlugin?: (pluginId: string) => boolean;
  /**
   * Query a bounded set of features from GeoLibre's official Overture Maps
   * PMTiles integration. The host enforces tile and feature limits.
   */
  queryOvertureFeatures?: (query: GeoLibreOvertureQuery) => Promise<GeoLibreOvertureQueryResult>;
  /**
   * Create a named Layers-panel group, optionally assigning existing layer ids
   * to it, and return the new group id. A call that names layers reuses a
   * same-named group holding only some of those layers (or none), such as the
   * one a reopened project restored, and returns that group's id instead.
   */
  addLayerGroup?: (name?: string, layerIds?: string[]) => string;
  /**
   * Move existing layers into a Layers-panel group (or out of one, with a null
   * group id). Lets a plugin append to a group it created earlier instead of
   * creating a second group with the same name. No-op if the group is gone.
   *
   * With `beforeLayerId`, the layers are placed directly beneath that layer, as
   * dragging them there in the Layers panel does; the layer list (see
   * {@link getLayers}) runs from the bottom of the map up, so naming its first
   * id puts them below every other layer. Because every group stays a single
   * contiguous block, placement beneath an anchor inside another group is only
   * preserved when `beforeLayerId` is that group's bottom-most member; naming a
   * higher member in another group lets group contiguity pull the moved layers
   * above it. An omitted, empty, or unknown `beforeLayerId` places the layers
   * at the end of the group (or the top of the map with a null group id).
   */
  moveLayersToGroup?: (layerIds: string[], groupId: string | null, beforeLayerId?: string) => void;
  /**
   * Nest a Layers-panel group inside another one, or lift it back to the panel
   * root with a null parent id. The group-of-groups counterpart of
   * {@link moveLayersToGroup}, so a plugin can build the same nested folders a
   * user can build by hand in the Layers panel.
   *
   * No-op when either id is unknown, when the group is already in that parent,
   * or when the move would make a group its own ancestor (the host refuses the
   * cycle rather than corrupting the tree).
   */
  moveLayerGroupToGroup?: (id: string, parentId: string | null) => void;
  /** Remove a Layers-panel group without removing its child layers. */
  removeLayerGroup?: (id: string) => void;
  /**
   * Every Layers-panel group, with the parent link that spells out the folder
   * tree. The read half of the group API: a plugin needs it to address a group
   * it did not create itself, since {@link addLayerGroup} is otherwise the only
   * source of group ids. The order is the host's own group order, not the
   * panel's (which re-orders a group after its parent for display).
   */
  listLayerGroups?: () => GeoLibreLayerGroupSummary[];
  fitBounds?: (bounds: [number, number, number, number]) => void;
  /**
   * Frame a store layer's extent, as the Layers panel's zoom-to does. Returns
   * false, without moving the camera, when the layer is missing or its extent
   * is unknown. On the 3D globe a layer still loading (a 3D tileset or scene
   * layer just added) is framed once it has loaded, so this can be called
   * right after adding the layer.
   */
  fitLayer?: (layerId: string) => boolean;
  /**
   * The geographic extent the primary map currently shows, as
   * `[west, south, east, north]` in degrees, or `null` when no map is mounted
   * (or the globe is mid-morph and has no bounded view).
   *
   * The renderer-neutral replacement for `getMap()?.getBounds()`, which is the
   * shape a catalog or service browser needs to narrow a search to the
   * viewport. `getMap()` answers `null` on the globe, so a plugin reading
   * bounds through it silently drops the filter there and searches the whole
   * world while its "current view only" checkbox stays ticked — use this
   * instead in any plugin that declares `engines: ["maplibre", "cesium"]`.
   * A crossing of the antimeridian is unwrapped (east > 180), as
   * `MapExtent` carries it everywhere else in the app.
   */
  getViewBounds?: () => [number, number, number, number] | null;
  getMap?: () => MapLibreMap | null;
  /**
   * Register a custom URL scheme in the host's MapLibre protocol registry,
   * which the Cesium and ArcGIS renderers also read tiles through (Mapbox does
   * not). Returns an idempotent disposer. GeoLibre also releases it when the
   * plugin stops. Use a plugin-specific scheme and honour MapLibre's abort
   * signal.
   */
  registerMapProtocol?: (scheme: string, load: AddProtocolAction) => () => void;
  /** Active primary renderer, including while its canvas is being replaced. */
  getMapRenderer?: () => MapRendererKind;
  /**
   * The CRS the primary map is drawn in, or `null` on the default Web
   * Mercator map or globe, and on renderers other than MapLibre (only MapLibre
   * draws other CRSs). On a map in another CRS the host asks WMS and ArcGIS
   * export layers for each tile's box in `wmsSrs ?? code`, so a WMS that lists
   * that CRS lines up even without EPSG:3857, and it does not draw XYZ, vector
   * tile or MBTiles layers. A plugin's own tiles and deck.gl overlays are not
   * adapted. A newly picked CRS shows up here only once it has resolved (an
   * EPSG code loads the EPSG tables first); {@link onMapCrsChange} reports it.
   */
  getMapCrs?: () => GeoLibreMapCrs | null;
  /**
   * Subscribe to the value {@link getMapCrs} returns changing: the user picking
   * another CRS, leaving one, or switching renderer. Does not call back
   * immediately. Switching CRS rebuilds the style, which drops layers and
   * sources a plugin added to the map itself; re-add them on the map's next
   * `style.load`. Call the returned unsubscribe function on deactivation.
   */
  onMapCrsChange?: (listener: (crs: GeoLibreMapCrs | null) => void) => () => void;
  /**
   * Draw the primary map in a CRS, with the checks and effects of choosing it in
   * Settings: `id` is a preset id or `"EPSG:<code>"`, `null` the default map. The
   * choice is a project preference, so it marks the project unsaved. Resolves to
   * `false`, leaving the map as it is, when the value cannot be drawn or the
   * renderer is not MapLibre. `true` means the switch has started: it rebuilds
   * the style, and {@link onMapCrsChange} reports when it lands.
   */
  setMapCrs?: (id: string | null) => Promise<boolean>;
  /** Native ArcGIS view; null while another engine is active. */
  getArcgisView?: () => ReturnType<import("@geolibre/map").ArcgisEngine["getView"]>;
  /**
   * The MapLibre-shaped map controls receive on the ArcGIS renderer (null
   * while another engine is active): camera, events, projection and DOM go
   * through the view, and its style is recorded rather than handed to the SDK.
   * The host draws what the style holds in two ways: a layer mirrored into
   * the GeoLibre store is drawn from that store record, and any other GeoJSON
   * fill, line, circle or text layer is drawn as the host's own graphics (see
   * "Plugin controls" in docs/arcgis-renderer.md). Raster or vector-tile
   * sources that are not mirrored, icons and custom layers are not drawn.
   * Read it through `getControlMap` in `style-map.ts` rather than directly.
   */
  getArcgisControlMap?: () => MapLibreMap | null;
  /**
   * The same recording map on the Cesium globe (null while another engine is
   * active, and in a split pane): camera, events and DOM go through the globe,
   * a layer mirrored into the store is drawn by the globe's layer sync, and
   * any other GeoJSON fill, line, circle or text layer is drawn as globe
   * entities clamped to the ground. Read it through `getControlMap` in
   * `style-map.ts` rather than directly.
   */
  getCesiumControlMap?: () => MapLibreMap | null;
  /** Native Mapbox map, available only while Mapbox is the primary renderer. */
  getMapboxMap?: () => ReturnType<import("@geolibre/map").MapboxEngine["getMapboxMap"]>;
  /**
   * The mapbox-gl namespace, available only while Mapbox is the primary
   * renderer. For the rare plugin that must build Mapbox's own `Marker`,
   * `Popup` or `LngLatBounds` on the map handed out by {@link getMapboxMap}
   * (MapLibre's classes throw on a mapbox-gl map); everything else stays on
   * the Style Spec surface `getStyleMap` presents.
   */
  getMapboxGl?: () => ReturnType<import("@geolibre/map").MapboxEngine["getMapboxGl"]> | null;
  /**
   * The Mapbox access token the primary map was built with — `null` off the
   * Mapbox renderer, and also on it when the app has no token configured.
   * Needed only by a plugin that constructs a *second* Mapbox
   * map: mapbox-gl reads its token from the global `mapboxgl.accessToken`
   * unless the constructor is handed one, and GeoLibre passes it per map rather
   * than setting that global, so a second map built without it refuses to
   * render.
   */
  getMapboxAccessToken?: () => string | null;
  /**
   * The primary Cesium globe's native scene, or `null` when the primary map is
   * not a globe (or is still mounting). The globe's counterpart to
   * {@link getMap}: a plugin that declares `engines: ["maplibre", "cesium"]`
   * branches on which of the two is non-null. The handle carries the
   * `@cesium/engine` namespace, so a plugin never imports Cesium itself.
   */
  getCesiumScene?: () => CesiumSceneHandle | null;
  /**
   * Open an http(s) URL in the system browser. Needed because the Tauri
   * desktop webview ignores `window.open`/`target="_blank"` and would open the
   * link inside the app instead; the host routes through the opener plugin
   * there and falls back to `window.open` on the web build. Non-http(s) URLs
   * are ignored. Plugins should call this rather than `window.open` directly.
   */
  openExternalUrl?: (url: string) => void;
  /**
   * Open a `.geolibre.json` project from an `http(s)://` or `s3://` URL,
   * replacing the current project. An S3 object in a bucket a configured
   * connection covers is read with its credentials. Rejects with an
   * explanatory error when the file cannot be read or is not a valid project;
   * resolves quietly when `signal` aborts.
   */
  openProjectFromUrl?: (url: string, signal?: AbortSignal) => Promise<void>;
  pickLocalDirectoryFiles?: () => Promise<File[] | null>;
  /**
   * Prompt the user (desktop only) to pick one or more vector files via the
   * native dialog, returning each with any shapefile sidecars discovered in the
   * same directory and the absolute `sourcePath` it was read from. The sidecars
   * let a host with filesystem access load a loose `.shp` without the user
   * selecting every component (`.shx`, `.dbf`, ...); the path lets the Add
   * Vector Layer panel persist it so the layer can be re-read on reopen. Present
   * only on hosts with filesystem access (the desktop build); absent on the web
   * (browsers cannot read sibling files or expose paths), so its presence
   * doubles as a desktop capability check. Resolves to an empty array when the
   * dialog is cancelled.
   */
  pickVectorFilesWithSidecars?: () => Promise<GeoLibrePickedVectorFile[]>;

  /**
   * Desktop-native downloader for Add Vector Layer URL sources. The web app
   * leaves this unset so the control uses ordinary browser networking.
   *
   * Must resolve to a `File` rather than a bare `Blob`, and to the *same* object
   * for concurrent callers asking for one URL. The vector control keys its
   * per-source caches (a KMZ's unzipped KML, a GeoPackage's bytes) on the source
   * object and wraps a plain `Blob` in a fresh `File` per call, so returning a
   * `Blob` would make every sibling layer of a multi-layer container re-unzip
   * and re-register the same archive. The type says `File` so that contract is
   * enforced rather than only documented.
   */
  fetchVectorUrl?: (url: string) => Promise<File | null>;
  /**
   * Read a local vector file back into a File (with any shapefile sidecars) from
   * the absolute path persisted on a layer's `sourcePath`, so the Add Vector
   * Layer restore can reload a desktop local-file layer when a project reopens.
   * Resolves to null off the desktop host, or when the file can no longer be
   * read (moved or deleted).
   */
  readLocalVectorFile?: (path: string) => Promise<{
    file: File;
    companionFiles: File[];
    nativeData?: FeatureCollection;
  } | null>;
  /**
   * Save text content to a file chosen by the user. The host handles the
   * platform specifics (a native save dialog under Tauri, a browser download
   * on the web), so plugins can export data without depending on the runtime.
   * Pass `options` to control the file-type label/extensions (defaults to
   * GeoJSON).
   */
  exportTextFile?: (filename: string, content: string, options?: GeoLibreFileDialogOptions) => void;
  /**
   * Save binary content (`Blob` or `Uint8Array`) to a file chosen by the user.
   * The host handles platform specifics (a native save dialog under Tauri, a
   * File System Access picker or browser download on the web). Resolves to the
   * saved file path/name, or `null` when the user cancels on desktop or in
   * browsers with `showSaveFilePicker`. On download-fallback browsers, a
   * cancelled `options.promptName` dialog resolves to `null`; otherwise the
   * fallback cannot detect browser download cancellation and resolves to the
   * file name.
   */
  saveBinaryFile?: (
    filename: string,
    data: Blob | Uint8Array,
    options?: GeoLibreFileDialogOptions,
  ) => Promise<string | null>;
  /**
   * Convert WGS84 GeoJSON features to GeoParquet and save them through the
   * host's native or browser file dialog. `filename` is the base name without
   * an extension. Resolves to the saved path/name, or null when cancelled.
   */
  exportGeoParquetFile?: (filename: string, data: FeatureCollection) => Promise<string | null>;
  /**
   * Return a redacted, serializable snapshot of the current GeoLibre project.
   * Plugins can embed this snapshot in portable HTML viewers without copying
   * the host's layer/style serialization logic.
   */
  getProjectSnapshot?: () => GeoLibreProject;
  /**
   * Prompt the user to pick a text file and return its contents (a native open
   * dialog under Tauri, a file input on the web). Resolves to null when the
   * user cancels. Plugins can import data without depending on the runtime.
   *
   * Web-only caveat: browsers do not fire a cancel event for `<input
   * type="file">`, so on the web the returned promise stays pending if the
   * user dismisses the dialog without choosing a file. Under Tauri (the
   * primary desktop target) cancel resolves to null as expected.
   */
  importTextFile?: (options?: GeoLibreFileDialogOptions) => Promise<string | null>;
  registerExternalNativeLayer?: (layer: GeoLibreExternalNativeLayerRegistration) => void;
  unregisterExternalNativeLayer?: (id: string) => void;
  addMapControl: (control: IControl, position?: GeoLibreMapControlPosition) => boolean;
  removeMapControl: (control: IControl) => void;
  /**
   * Open a built-in panel using the host's existing control. Idempotent; the
   * menu checkmark follows. Minimap options also update an already open map
   * and survive basemap changes until it is closed; Measure options update an
   * already open panel. Controls initialize asynchronously. Optional on older
   * hosts.
   */
  openControlPanel?: {
    (id: "minimap", options: GeoLibreMinimapOptions): void;
    (id: "measure", options: GeoLibreMeasureOptions): void;
    (id: GeoLibreControlPanelId): void;
  };
  /** Close a built-in panel, as its menu toggle does. Optional on older hosts. */
  closeControlPanel?: (id: GeoLibreControlPanelId) => void;
  /** Read the built-in panel's menu visibility state. Optional on older hosts. */
  isControlPanelVisible?: (id: GeoLibreControlPanelId) => boolean;
  setBuiltInMapControlVisible: (control: GeoLibreBuiltInMapControl, visible: boolean) => boolean;
  getBuiltInMapControlPosition: (control: GeoLibreBuiltInMapControl) => GeoLibreMapControlPosition;
  setBuiltInMapControlPosition: (
    control: GeoLibreBuiltInMapControl,
    position: GeoLibreMapControlPosition,
  ) => boolean;
  /** Enable or disable GeoLibre's built-in DEM terrain without changing control visibility. */
  setTerrainEnabled?: (enabled: boolean) => boolean;
  /** Whether GeoLibre's built-in DEM terrain is currently active. */
  isTerrainEnabled?: () => boolean;
  /**
   * Resolve GeoLibre's own deck.gl modules so an external plugin can render
   * deck.gl layers (e.g. an `ArcLayer`) on the host's single deck.gl instance.
   * Bundling a second copy is not viable: deck.gl and luma.gl throw on a
   * version mismatch and share global singletons, so a plugin's own copy fails
   * to render. Always present on the GeoLibre desktop and web hosts; typed
   * optional for forward-compatibility with host variants that may not ship
   * deck.gl, so plugins should still call it with optional chaining.
   */
  getDeckGL?: () => Promise<GeoLibreDeckGL>;
  /**
   * Set (or clear, with `[]`) this plugin's deck.gl layers on the host's single
   * shared interleaved overlay, so they draw in the map's depth buffer together
   * with Google 3D Tiles, COG rasters and the Deck.gl layers GeoLibre renders
   * itself. Build the layers from the modules {@link getDeckGL} returns.
   *
   * Each call replaces the plugin's previous list, so animate by calling it
   * again with updated layers. The layers draw after the built-in producers, in
   * the order given, and are removed when the plugin deactivates. The host
   * injects the owner: a plugin can only change its own layers, and calls from a
   * plugin that is not active are ignored. Where the renderer cannot host an
   * interleaved overlay the layers are kept but nothing is drawn.
   *
   * Do not create your own
   * `mapbox.MapboxOverlay` with `interleaved: true`: deck.gl keeps one
   * interleaved Deck per map, so a second one makes other layers vanish. Typed
   * optional for forward-compatibility, so call it with optional chaining.
   */
  setDeckLayers?: (layers: import("@deck.gl/core").Layer[]) => void;
  /**
   * Record the live map to a video, as the Record Video dialog does, including
   * the layers drawn with {@link setDeckLayers}. Resolves once capture has begun,
   * so start an animation after it.
   *
   * The recording ends when the plugin calls `stop()`, after `maxSeconds`, when
   * the user presses Stop on the indicator GeoLibre shows, when the plugin
   * deactivates, or when the map renderer changes. `finished` tells the plugin
   * in every case. The host does not save the video: the plugin gets the `Blob`,
   * which is empty when the recording ended before its first frame.
   *
   * Rejects when the browser cannot record the map, while another recording
   * runs (the dialog's included), and for a plugin that is not active.
   */
  startMapRecording?: (
    options?: GeoLibreMapRecordingOptions,
  ) => Promise<GeoLibreMapRecordingHandle>;
  /**
   * Resolve GeoLibre's own `maplibre-gl-raster` module so an external plugin can
   * render Cloud-Optimized GeoTIFFs through the host's instance instead of
   * bundling its own. maplibre-gl-raster pulls in deck.gl and luma.gl, which
   * throw on a second copy (luma.gl: "already initialized"); a bundled plugin
   * copy therefore fails to activate. GeoLibre already ships maplibre-gl-raster
   * (the built-in raster layer uses it), so it hands plugins the same instance.
   * Always present on the GeoLibre desktop and web hosts; typed optional for
   * forward-compatibility, so plugins should call it with optional chaining.
   */
  getMaplibreGlRaster?: () => Promise<typeof import("maplibre-gl-raster")>;
  /**
   * Resolve GeoLibre's own `maplibre-gl-lidar` module so an external plugin can
   * read and draw point clouds through the host's instance instead of bundling
   * its own: its `PointCloudLoader` and `CopcStreamingLoader` decode LAS/LAZ/COPC
   * with the LAZ WebAssembly the host already serves, and its `LidarControl`,
   * `LidarLayerAdapter`, and `DeckOverlay` render on the host's single deck.gl
   * instance. A bundled copy carries a second deck.gl/luma.gl, which throws
   * (luma.gl: "already initialized"), and must ship its own WebAssembly, which a
   * desktop install cannot always serve. Use it for points the LiDAR layer does
   * not model, or a custom point renderer; for a plain point cloud layer use
   * {@link addPointCloudLayer}. Always present on the GeoLibre desktop and web
   * hosts; typed optional for forward-compatibility, so plugins should call it
   * with optional chaining.
   */
  getMaplibreGlLidar?: () => Promise<typeof import("maplibre-gl-lidar")>;
  /**
   * Resolve the host's shared proj4 module namespace instead of bundling a copy.
   * Its `default` export is the callable library. Pass CRS definitions directly
   * or register plugin-prefixed names through `default.defs`; do not register
   * or redefine EPSG names. The mutable registry is shared with the host and
   * all plugins, so conflicting definitions can corrupt later reprojections.
   * Optional for older or variant hosts; plugins must handle its absence.
   */
  getProj4?: () => Promise<typeof Proj4>;
  /**
   * Set the map projection preference (persisted in app state, so the host's
   * projection enforcement keeps it). deck.gl-backed plugins call this with
   * `"mercator"` because deck.gl's tiled rendering does not support globe view;
   * a raw `map.setProjection` is reverted on the next idle by the host.
   *
   * There is no automatic rollback: a plugin that forces a projection on
   * activate should save the user's choice with {@link getMapProjection} first
   * and restore it on `deactivate`, otherwise the user is left in the forced
   * projection after the plugin is turned off. Fall back when the getter is
   * absent on an older host so `deactivate` never passes `undefined` (the
   * runtime guard ignores it, stranding the user in the forced projection):
   *
   * ```ts
   * const saved = app.getMapProjection?.() ?? "globe";
   * app.setMapProjection?.("mercator");
   * // on deactivate:
   * app.setMapProjection?.(saved);
   * ```
   */
  setMapProjection?: (projection: "globe" | "mercator") => void;
  /** Current map projection preference. */
  getMapProjection?: () => "globe" | "mercator";
  /**
   * Register a plugin-owned right-sidebar panel that docks beside the built-in
   * Style panel and behaves like a first-class part of the workspace. Returns
   * an unregister function (call it from `deactivate`). The panel is not shown
   * until `openRightPanel(panel.id)` runs. While a plugin panel is the active
   * right-side workspace the host collapses the Style panel to its rail and
   * restores it when the plugin panel closes. Typed optional for
   * forward-compatibility with host variants without a right sidebar, so
   * plugins should call it with optional chaining.
   */
  registerRightPanel?: (panel: GeoLibreRightPanelRegistration) => () => void;
  /** Remove a previously registered right panel (closing it if active). */
  unregisterRightPanel?: (id: string) => void;
  /**
   * Make the panel the active right-side workspace and expand it. Returns false
   * if no panel with that id is registered. Re-opening a collapsed panel
   * expands it.
   */
  openRightPanel?: (id: string) => boolean;
  /** Collapse the active right panel to its rail without closing it. */
  collapseRightPanel?: (id: string) => void;
  /** Close the active right panel and restore the Style panel. */
  closeRightPanel?: (id: string) => void;
  /** Id of the active right-side workspace panel, or null when none is open. */
  getActiveRightPanel?: () => string | null;
  /**
   * Dock the active panel at any dock, mirroring the user-facing controls so a
   * plugin can reposition its own panel. The four positional docks behave like
   * the move buttons; `replace-style` switches the panel into the shared Style
   * rail (the inverse of detaching it back to a positional dock). No-op when no
   * panel is active. See {@link GeoLibreRightPanelDock}.
   */
  setActiveRightPanelDock?: (dock: GeoLibreRightPanelDock) => void;
  /** Where the active panel docks, or null when none is open. */
  getActiveRightPanelDock?: () => GeoLibreRightPanelDock | null;
  /**
   * The host's active UI language as a BCP 47-ish catalog code (`"en"`, `"zh"`,
   * `"pt-BR"`, …). Plugins render their panels as plain DOM and so cannot use
   * the host's React i18n hooks; this, {@link onLocaleChange} and
   * {@link translate} are the contract that lets that DOM follow the app
   * language (GeoLibre#2021). Typed optional for forward-compatibility with
   * hosts that ship no localization, so call it with optional chaining and fall
   * back to your own default.
   */
  getLocale?: () => string;
  /**
   * Subscribe to app language changes. The listener is called with the new
   * locale code after the host has switched (its catalog is already loaded, so
   * {@link translate} is safe to call from inside). Returns an unsubscribe
   * function — call it from `deactivate`, or the listener will keep re-rendering
   * DOM the plugin no longer owns.
   */
  onLocaleChange?: (listener: (locale: string) => void) => () => void;
  /**
   * Translate a key against the host's catalogs, falling back to
   * `defaultValue` when the active locale has no entry for it. `params` fills
   * `{{placeholder}}` interpolations.
   *
   * A plugin should pass its own English text as `defaultValue`, so its UI reads
   * correctly on a host with no entry for its keys and gains translations as
   * catalogs grow. Namespace keys by plugin id (`plugin.<id>.<something>`) to
   * avoid colliding with the host's own keys.
   */
  translate?: (
    key: string,
    defaultValue: string,
    params?: Record<string, string | number>,
  ) => string;
  /**
   * Ship a plugin's own translations, so an externally installed plugin can
   * localize without a GeoLibre catalog change. `resources` maps a locale code
   * to flat dotted keys, e.g.
   * `{ de: { "plugin.my-plugin.title": "Werkbank" } }`; {@link translate}
   * then resolves those keys in that locale.
   *
   * Only string values under `plugin.<id>.` are accepted (anything else is
   * dropped with a console warning), and a key the host's bundled catalogs
   * already define keeps the host's text. Registrations last for the session;
   * re-registering the same key is a no-op, so call it once from `activate`.
   */
  registerTranslations?: (resources: Record<string, Record<string, string>>) => void;
  /**
   * Save small secrets (access tokens, API keys) for this plugin. On the
   * desktop app they live in the OS credential store; on the web build, the
   * Jupyter embed and mobile they live in localStorage. Reads are synchronous
   * because the host loads every value at startup.
   *
   * Names are 1-64 characters of `[A-Za-z0-9_-]`. The host scopes each name to
   * the calling plugin (`plugin.<pluginId>.<name>`), so plugins never pass
   * their own id. This is storage, not isolation: plugins are trusted code and
   * can still read each other's values. Never put secrets in `getProjectState`.
   */
  credentials?: GeoLibrePluginCredentials;
  /**
   * The redirect URI to register with an OAuth provider for
   * {@link authorizeInPopup}: the app's callback page on the web, its custom URL
   * scheme on the desktop. Typed optional for forward-compatibility with host
   * variants, so call it with optional chaining.
   */
  getOAuthRedirectUri?: () => string;
  /**
   * Run an OAuth authorization-code sign-in: send the user to the provider's
   * page (a popup on the web, the system browser on the desktop) and resolve
   * with the authorization code it redirects back with. The URL must carry a
   * `state` and a `redirect_uri` equal to {@link getOAuthRedirectUri}; the
   * callback is accepted only when its `state` matches. The plugin keeps its
   * PKCE verifier and exchanges the code itself. On the web, call it from a
   * click handler before any `await`, or the browser blocks the popup.
   *
   * `options.issuer` is the provider's issuer identifier, an absolute `https:`
   * or `http:` URL (RFC 9207), for example the issuer a Keycloak realm
   * publishes. When given, the callback must carry an `iss` parameter that
   * equals it exactly; a missing or different `iss` rejects with
   * `invalid-callback`. Providers that always send `iss` (Keycloak 23 and later)
   * need it. When omitted, a callback that carries any `iss` is refused.
   * `options.timeoutMs` is how long the user has to finish (default five
   * minutes).
   *
   * Rejects with an error whose `reason` is a {@link GeoLibreOAuthFailure}.
   * Typed optional for forward-compatibility with host variants, so call it
   * with optional chaining.
   */
  authorizeInPopup?: (
    authorizationUrl: string,
    options?: { timeoutMs?: number; issuer?: string },
  ) => Promise<string>;
  /**
   * Register a plugin-owned top-level toolbar menu shown in the GeoLibre banner
   * beside the built-in menus, with nested submenus and action items. Returns
   * an unregister function (call it from `deactivate`). Re-registering the same
   * id replaces the menu. Typed optional for forward-compatibility with hosts
   * that have no top toolbar, so call it with optional chaining.
   *
   * The host tracks which plugin owns each menu so the toolbar can place it by
   * owner (e.g. external plugin menus after Help); that is injected internally
   * by the PluginManager, so plugins never pass an owner here.
   */
  registerToolbarMenu?: (menu: GeoLibreToolbarMenu) => () => void;
  /** Remove a previously registered toolbar menu. */
  unregisterToolbarMenu?: (id: string) => void;
  /**
   * Add items to one of the built-in toolbar menus (Add Data, Processing,
   * Controls), the way a QGIS plugin adds itself to the Vector or Raster menu.
   * The host nests the items under a submenu named after the plugin, after the
   * built-in entries. Returns an unregister function (call it from
   * `deactivate`). Re-registering the same id replaces the contribution. An
   * unknown `menu` warns and is ignored rather than throwing. Typed optional
   * for forward-compatibility, so call it with optional chaining.
   */
  registerMenuContribution?: (contribution: GeoLibreMenuContribution) => () => void;
  /** Remove a previously registered menu contribution. */
  unregisterMenuContribution?: (id: string) => void;
  /**
   * Contribute processing tools through a typed provider (plugin API 1.2.0).
   * The host lists the provider's tools in the Processing menu's provider
   * tools dialog, the Model Builder palette and the assistant's algorithm
   * catalog, records provenance (engine id/version, parameters, input hashes)
   * for every run, and releases the provider when the plugin deactivates.
   * Returns an unregister function (call it from `deactivate`). Re-registering
   * the same provider id replaces it. Host runtime only: the sandbox RPC does
   * not expose it. Typed optional for forward-compatibility, so call it with
   * optional chaining.
   */
  registerProcessingProvider?: (provider: ProcessingToolProvider) => () => void;
  /**
   * Call the local processing sidecar (plugin API 1.2.0). `path` is a
   * sidecar-relative path such as `/providers`; the host resolves the base URL
   * for the current build (loopback on desktop, the same-origin `/sidecar`
   * proxy on the web) and attaches the per-launch auth token, which plugins
   * never see. Absolute URLs and paths containing `..` are rejected. Handed
   * to plugins bundled with the host only (external plugins do not receive
   * it, since the token authorises every sidecar route) and gated by the
   * deployment capability `processing:sidecar`; the promise rejects when the
   * sidecar is disabled.
   */
  fetchSidecar?: (path: string, init?: RequestInit) => Promise<Response>;
  /**
   * Receive files dropped on the map in a format this plugin reads. Handlers
   * are consulted before the built-in file groups, and can decide by content
   * for an extension they share with the core (such as `.zip`). Returns an
   * unregister function (call it from `deactivate`). Re-registering the same id
   * replaces the handler. Typed optional for forward-compatibility, so call it
   * with optional chaining.
   */
  registerFileHandler?: (handler: GeoLibreFileHandler) => () => void;
  /** Remove a previously registered file handler. */
  unregisterFileHandler?: (id: string) => void;
  /**
   * Register a plugin-owned floating panel: a draggable, closeable card the
   * host overlays on the map's top-left corner. Returns an unregister function
   * (call it from `deactivate`). The panel is not shown until
   * {@link openFloatingPanel} is called. Unlike a right panel, several floating
   * panels can be open at once and they do not shrink the map.
   */
  registerFloatingPanel?: (panel: GeoLibreFloatingPanelRegistration) => () => void;
  /** Remove a registered floating panel (closing it if open). */
  unregisterFloatingPanel?: (id: string) => void;
  /** Open a floating panel (or bring an already-open one to the front). */
  openFloatingPanel?: (id: string) => boolean;
  /** Close an open floating panel. */
  closeFloatingPanel?: (id: string) => void;
  /** Ids of the currently open floating panels, in stacking order. */
  getOpenFloatingPanels?: () => string[];
}

/**
 * An action item in a plugin {@link GeoLibreToolbarMenu}. Selecting it runs
 * {@link onSelect} (for example, to open a right panel or floating panel).
 */
export interface GeoLibreToolbarMenuAction {
  /** Discriminator; defaults to "action" when omitted. */
  type?: "action";
  /** Stable id, unique within the menu. */
  id: string;
  /**
   * Label shown in the menu. Pass a getter function to make it reactive, the
   * way panel titles already are: the host re-reads every label each time it
   * renders the menu tree, and it re-renders on `languageChanged`, so a getter
   * wired to a translation follows the app language without the plugin
   * re-registering its menu. A plain string is frozen at registration time.
   */
  label: GeoLibreToolbarLabel;
  /** Optional icon: a URL or `data:` URI rendered as an image. */
  icon?: string;
  /** When true, the item is shown disabled and cannot be selected. */
  disabled?: boolean;
  /** Invoked when the user selects the item. */
  onSelect: () => void;
}

/** A nested submenu in a plugin {@link GeoLibreToolbarMenu}. */
export interface GeoLibreToolbarSubmenu {
  type: "submenu";
  /** Stable id, unique within the parent menu. */
  id: string;
  /** Label shown on the submenu trigger. Reactive getters allowed, as above. */
  label: GeoLibreToolbarLabel;
  /** Optional icon: a URL or `data:` URI rendered as an image. */
  icon?: string;
  /** Child items (actions, separators, or further submenus). */
  items: GeoLibreToolbarMenuItem[];
}

/** A divider between groups of items in a plugin toolbar menu. */
export interface GeoLibreToolbarSeparator {
  type: "separator";
  /** Optional id (only needed as a stable React key when you have many). */
  id?: string;
}

/** One entry in a plugin toolbar menu: an action, a submenu, or a separator. */
export type GeoLibreToolbarMenuItem =
  | GeoLibreToolbarMenuAction
  | GeoLibreToolbarSubmenu
  | GeoLibreToolbarSeparator;

/**
 * A plugin-owned top-level toolbar menu. The host renders it as a dropdown
 * button in the banner beside the built-in menus.
 */
export interface GeoLibreToolbarMenu {
  /** Stable unique id used to unregister the menu. */
  id: string;
  /** Button label shown in the toolbar. Reactive getters allowed, as above. */
  label: GeoLibreToolbarLabel;
  /** Optional icon: a URL or `data:` URI rendered as an image. */
  icon?: string;
  /** Top-level items (actions, separators, or submenus). */
  items: GeoLibreToolbarMenuItem[];
}

/** The built-in toolbar menus a plugin can add items to. */
export const GEOLIBRE_MENU_CONTRIBUTION_TARGETS = ["addData", "processing", "controls"] as const;

/** A built-in toolbar menu that accepts plugin contributions. */
export type GeoLibreMenuContributionTarget = (typeof GEOLIBRE_MENU_CONTRIBUTION_TARGETS)[number];

/**
 * Items a plugin adds to a built-in toolbar menu. The host renders them inside
 * a submenu named after the plugin at the end of {@link menu}; contributions
 * from the same plugin to the same menu share that submenu, separated by a
 * divider.
 */
export interface GeoLibreMenuContribution {
  /** Stable unique id used to unregister the contribution. */
  id: string;
  /** The built-in menu to add the items to. */
  menu: GeoLibreMenuContributionTarget;
  /** The items (actions, separators, or submenus), same shape as toolbar menus. */
  items: GeoLibreToolbarMenuItem[];
}

/** What a {@link GeoLibreFileHandler} is told about a dropped file when claiming it. */
export interface GeoLibreDroppedFileInfo {
  /** The file name, without any directory. */
  name: string;
  /** Path relative to the drop, starting with the folder name. Only for files inside a dropped folder. */
  path?: string;
  /** Size in bytes. */
  size: number;
  /**
   * Paths inside the archive, read from its central directory without loading
   * the archive. Only for a readable `.zip`.
   */
  entries?: string[];
}

/** A dropped file a handler can read, the same on web and desktop. */
export interface GeoLibreDroppedFile extends GeoLibreDroppedFileInfo {
  /** Read the whole file. */
  arrayBuffer: () => Promise<ArrayBuffer>;
  /** Read the whole file as UTF-8 text. */
  text: () => Promise<string>;
}

/**
 * A plugin's handler for a file format dropped on the map or loaded by URL
 * (`?data=` and the embed `addData` command). Project files are still opened
 * first, and files no handler claims load as they would without it.
 */
export interface GeoLibreFileHandler {
  /** Stable unique id used to unregister the handler. */
  id: string;
  /** Shown in the drop status message: "Opened by <name>". */
  name: string;
  /** Cheap pre-filter such as `[".zip", ".xml"]`. Only matching files are offered. */
  extensions: string[];
  /**
   * Names this handler answers to as a `dataType` hint, such as `["isoxml"]`:
   * lower-case letters, digits and hyphens, at most 32 characters. A file
   * loaded by URL with `dataType=<name>` goes straight to {@link open}, without
   * {@link claim} and without the {@link extensions} filter. `lidar` is built in
   * and cannot be declared. When two handlers declare a name, the first
   * registered one keeps it.
   */
  dataTypes?: string[];
  /**
   * Claim files from the drop. Gets every dropped file that matched
   * {@link extensions}, so a handler can take a multi-file set. Returns the
   * files it takes; an empty list means "not mine". A rejection counts as "not
   * mine" too.
   */
  claim: (
    files: GeoLibreDroppedFileInfo[],
  ) => GeoLibreDroppedFileInfo[] | Promise<GeoLibreDroppedFileInfo[]>;
  /** Load the claimed files: parse them, add layers, open a panel. */
  open: (files: GeoLibreDroppedFile[]) => void | Promise<void>;
}

/**
 * A plugin-owned floating panel: a draggable, closeable card the host overlays
 * on the map's top-left corner. The plugin owns only the body via {@link render}
 * (plain DOM); the host provides the card chrome (a draggable title bar with a
 * close button). Several floating panels can be open at once, and they do not
 * shrink the map.
 */
export interface GeoLibreFloatingPanelRegistration {
  /** Stable unique id used to open/close the panel. */
  id: string;
  /**
   * Title shown in the card's title bar. Pass a getter function to make the
   * title reactive: it is re-evaluated on every `getFloatingPanel` call, so it
   * picks up a new language without re-registering the panel. Caveat: the
   * registry itself does not subscribe to i18n events, so the getter is only
   * re-run when a consumer re-reads the panel. Today every host component that
   * displays a title also calls `useTranslation()`, whose `languageChanged`
   * re-render re-reads the panel as a side effect; a host that reads a panel
   * without that subscription would show a stale title after a language switch
   * until the next registry mutation, and should re-read the panel itself on
   * language change. A plain string is frozen at registration time.
   */
  title: string | (() => string);
  /** Optional icon: a URL or `data:` URI rendered in the title bar. */
  icon?: string;
  /** Preferred card width in px (the host clamps it to a sensible range). */
  defaultWidth?: number;
  /**
   * Preferred card height in px. When set, the card opens at this height and its
   * body fills it (so a `height:100%` plugin element grows with the card);
   * omitted, the card sizes to its content. The host clamps it and lets the user
   * resize from the corner handle.
   */
  defaultHeight?: number;
  /**
   * Which corner of the map the card first opens at (default `top-left`). The
   * card stays freely draggable/resizable afterwards; a plugin can move it
   * between corners by re-registering with a new position (used to back the
   * Plugins-menu position submenu).
   */
  position?: GeoLibreMapControlPosition;
  /**
   * Populate the card body. Called once with an empty container the plugin
   * fills with its own DOM. The container stays mounted while the card is open,
   * so plugin state persists. May return a cleanup function the host runs when
   * the panel closes or is unregistered.
   */
  render: (container: HTMLElement) => void | (() => void);
  /** Called after the panel opens. */
  onOpen?: () => void;
  /** Called after the panel closes. */
  onClose?: () => void;
}

/**
 * Where a plugin panel docks. Four are positional, left to right: `left-of-layers`
 * (the far-left edge), `right-of-layers` (between the Layers panel and the map),
 * `left-of-style` (between the map and the Style panel), or `right-of-style` (the
 * far-right edge). The built-in panel on the docked side (Layers on the left,
 * Style on the right) collapses to its rail while the plugin panel is expanded
 * next to it.
 *
 * `replace-style` and `replace-layers` are non-positional **shared-rail** modes:
 * the panel shares the Style (right) or Layers (left) panel's sidebar surface
 * instead of sitting beside it as a separate rail. The host shows a single rail
 * on that edge listing both the plugin panel and the built-in panel; selecting
 * one expands it while the other stays as a rail entry, so a workbench-style
 * plugin feels like a first-class sidebar workspace rather than a second rail.
 * Unlike the positional docks, these modes are not part of the move-button step
 * sequence; the host's merge/detach buttons switch a panel in and out of them.
 */
export type GeoLibreRightPanelDock =
  | "left-of-layers"
  | "right-of-layers"
  | "left-of-style"
  | "right-of-style"
  | "replace-style"
  | "replace-layers";

/**
 * A plugin-owned dockable side panel. The host renders the registered panel in
 * its own dock (one of three positions beside the Layers/Style panels), with a
 * collapsible rail, a header (title plus move/collapse/close buttons), and a
 * resize handle. The plugin owns only the content: `render` is called once with
 * an empty container element the plugin fills with its own DOM (an external
 * plugin cannot share GeoLibre's React, so the contract is plain DOM rather
 * than a React node).
 */
export interface GeoLibreRightPanelRegistration {
  /** Stable unique id used to open/collapse/close the panel. */
  id: string;
  /**
   * Human-readable title shown in the panel header and collapsed rail.
   * Pass a getter function to make the title reactive: it is re-evaluated on
   * every `getRightPanel` call, so it picks up a new language without
   * re-registering the panel. Caveat: the registry itself does not subscribe
   * to i18n events, so the getter is only re-run when a consumer re-reads the
   * panel. Today every host component that displays a title also calls
   * `useTranslation()`, whose `languageChanged` re-render re-reads the panel
   * as a side effect; a host that reads a panel without that subscription
   * would show a stale title after a language switch until the next registry
   * mutation, and should re-read the panel itself on language change. A plain
   * string is frozen at registration time.
   */
  title: string | (() => string);
  /**
   * Where the panel docks initially: one of the four positional docks
   * (`left-of-layers`, `right-of-layers`, `left-of-style`, or `right-of-style`),
   * or a shared-rail mode (`replace-style`, the default, or `replace-layers`).
   * With a positional dock the built-in panel on the docked side (Layers on the
   * left, Style on the right) collapses to its rail while the plugin panel is
   * expanded next to it, and the user can move the panel between positions at
   * runtime with the move buttons in its header (or a plugin via
   * {@link GeoLibreAppAPI.setActiveRightPanelDock}). With a shared-rail mode the
   * panel shares the Style or Layers sidebar's single rail instead and is not
   * steppable (the header's merge/detach buttons switch it in and out).
   */
  dock?: GeoLibreRightPanelDock;
  /**
   * Optional icon for the collapsed rail. A URL or `data:` URI is rendered as
   * an image; any other value is ignored in favor of a default glyph.
   */
  icon?: string;
  /**
   * Preferred width of the expanded panel in pixels (desktop only; the host
   * clamps it to a sensible range). Defaults to the host's standard panel
   * width.
   */
  defaultWidth?: number;
  /**
   * Deactivate the owning plugin when the user closes this panel. Use for a
   * plugin whose panel is its entire UI, so panel and Plugins-menu state stay
   * in sync. The host defers deactivation until after `onExplicitClose`
   * returns; displacement by another panel does not deactivate the plugin.
   */
  deactivatePluginOnClose?: boolean;
  /**
   * Populate the panel body. Called once with an empty container when the panel
   * first becomes active; the plugin appends its own DOM. The container is kept
   * mounted across collapse so plugin state persists. May return a cleanup
   * function invoked when the panel is closed or unregistered.
   */
  render: (container: HTMLElement) => void | (() => void);
  /** Called after the panel opens (becomes the active workspace). */
  onOpen?: () => void;
  /** Called after the panel collapses to its rail. */
  onCollapse?: () => void;
  /** Called after the panel closes (releases the workspace). */
  onClose?: () => void;
  /** Called only when explicitly closed, not when another panel displaces it. */
  onExplicitClose?: () => void;
}

/**
 * What the AI Assistant is told about an inactive plugin it could turn on.
 * See {@link GeoLibrePlugin.assistant}.
 */
export interface GeoLibrePluginAssistantInfo {
  /**
   * One sentence on what the plugin's assistant tools do and which data they
   * cover, shown to the model while the plugin is off (at most 300
   * characters for an external plugin).
   */
  description: string;
}

export interface GeoLibrePlugin {
  id: string;
  name: string;
  version: string;
  /**
   * Plugin API version or SemVer range this plugin supports (for example
   * `"^1.0.0"` or `">=1.0.0 <2.0.0"`), checked separately from the GeoLibre
   * application version before activation. Omit for backwards compatibility
   * with legacy plugins.
   */
  pluginApiVersion?: string;
  activeByDefault?: boolean;
  /**
   * Renderers this plugin supports. Defaults to `["maplibre"]`.
   * Engine-neutral plugins (e.g. catalog/service browsers that only write to
   * the GeoLibre store) or plugins with multi-engine adapters declare
   * `["maplibre", "cesium"]`.
   */
  engines?: MapRendererKind[];
  /** Plugins in the same group cannot be active at the same time. */
  exclusiveGroup?: string;
  /**
   * Declares that this plugin registers AI Assistant tools once it is on, so
   * the assistant can offer to turn it on (`activate_plugin`) while it is off.
   * Tools only exist for an active plugin, so without this the assistant
   * cannot know an installed but inactive plugin could help.
   */
  assistant?: GeoLibrePluginAssistantInfo;
  /** At least one name is required for handleUrlParameters to be called. */
  urlParameterNames?: string[];
  /**
   * Activate the plugin. Return `false` to refuse activation. A plugin that
   * mounts asynchronously (e.g. behind a dynamic import) may return a Promise
   * that resolves to `false` (or rejects) when the mount ultimately fails; the
   * host then rolls back the optimistic active state so the Plugins menu does
   * not show a plugin that never came up.
   *
   * If a plugin auto-opens its control panel on activation, expand it with a
   * `setTimeout(() => control.expand(), 0)` (the convention every built-in
   * control follows). On a project restore the host re-collapses panels one
   * tick after that expand so a loaded project does not bury the map (#952);
   * deferring the expand by more than one tick would defeat that and leave the
   * panel open after restore.
   */
  activate: (app: GeoLibreAppAPI) => boolean | void | Promise<boolean | void>;
  deactivate: (app: GeoLibreAppAPI) => void;
  /**
   * Called once per URL context after the map and plugins are ready.
   * Requires urlParameterNames to be non-empty; otherwise this hook is never
   * invoked. A handler that throws is not counted as handled, so a later
   * dispatch for the same context retries it.
   */
  handleUrlParameters?: (app: GeoLibreAppAPI, params: URLSearchParams) => void | Promise<void>;
  getMapControlPosition?: () => GeoLibreMapControlPosition;
  setMapControlPosition?: (
    app: GeoLibreAppAPI,
    position: GeoLibreMapControlPosition,
  ) => boolean | void;
  getProjectState?: () => unknown;
  applyProjectState?: (app: GeoLibreAppAPI, state: unknown) => boolean | void;
  /**
   * Set when the plugin persists its own panel open/collapsed state through
   * getProjectState/applyProjectState.
   *
   * The project-restore pass collapses every control it adds so a loaded
   * project does not bury the map under expanded panels (#952). That heuristic
   * is right for panels which auto-expand on activation and carry no saved
   * state, but wrong for a plugin whose collapsed state is part of the project:
   * the blanket collapse overrides the user's saved `collapsed: false` and,
   * because collapsing mutates the control's live state, a later re-save writes
   * the collapsed state back into the project file. Declaring this opts out of
   * the sweep — the restored config is then the only thing deciding whether the
   * panel opens.
   */
  restoresPanelCollapseState?: boolean;
  /**
   * Set when the plugin's project state is project *data* rather than a
   * preference (e.g. point labels): every project load then calls
   * `applyProjectState`, with `undefined` when the file has no state for the
   * plugin, so data from the previously open project is not carried over
   * (and re-saved) into one that never had it.
   */
  clearsStateOnProjectLoad?: boolean;
  /**
   * Set when the plugin is a workspace tool rather than part of a project
   * (e.g. the S3 Browser panel). Its activation belongs to the session: a
   * project load or a map swap leaves it running when the project does not
   * list it, and it is left out of the saved `activePluginIds`, so opening a
   * project from its panel does not close the panel, and sharing a project
   * does not open the panel for whoever opens it.
   *
   * Only for plugins that add no map controls or map layers of their own (they
   * may still add layers through the store): the plugin is not re-activated
   * when the map is replaced.
   */
  sessionScoped?: boolean;
}

/**
 * Optional capabilities an external plugin may declare in `plugin.json` so
 * Manage Plugins can disclose what surfaces the plugin accesses.
 */
export type GeoLibrePluginCapability = "network" | "filesystem" | "sidecar" | "mapWrite" | "ui";

/** Execution isolation mode for external plugins. */
export type GeoLibrePluginRuntimeMode = "host" | "worker" | "iframe";

/** Fine-grained runtime-enforced permissions for sandboxed external plugins. */
export type GeoLibreSandboxCapability =
  | "mapRead"
  | "mapWrite"
  | "layersRead"
  | "layersWrite"
  | "ui"
  | "network"
  | "storage";

/** Explicit permission manifest enforced by the sandboxed plugin host. */
export interface GeoLibrePluginPermissionManifest {
  capabilities: GeoLibreSandboxCapability[];
  /** Optional HTTPS hostnames allowed for proxied `network` requests. */
  allowedHosts?: string[];
  /** Maximum declarative UI nodes per render update (default 250). */
  maxUiNodes?: number;
}

export interface GeoLibreExternalPluginManifest {
  id: string;
  name: string;
  version: string;
  entry: string;
  /**
   * Plugin API version or SemVer range this plugin supports (for example
   * `"^1.0.0"` or `">=1.0.0 <2.0.0"`), separate from the registry's
   * `minGeoLibreVersion` application version check. Validated when loading the
   * manifest and checked against the host plugin API version before activation.
   */
  pluginApiVersion?: string;
  description?: string;
  style?: string;
  /**
   * Execution runtime isolation mode. `"worker"` runs the plugin off the main
   * thread inside an opaque-origin Web Worker bridged via `MessageChannel`
   * (default when `permissions` are declared), `"iframe"` runs it inside a
   * `<iframe sandbox="allow-scripts">` with strict CSP and declarative UI
   * messaging, and `"host"` runs legacy manifests directly in the host context.
   */
  runtime?: GeoLibrePluginRuntimeMode;
  /**
   * Explicit capability-based permission manifest enforced at runtime when the
   * plugin runs inside `"worker"` or `"iframe"` isolation.
   */
  permissions?: GeoLibrePluginPermissionManifest;
  /**
   * Renderers this plugin supports. Defaults to `["maplibre"]`.
   */
  engines?: MapRendererKind[];
  /**
   * Optional self-declared capability labels (`network`, `filesystem`,
   * `sidecar`, `mapWrite`, `ui`). Displayed as advisory badges for installed
   * archive plugins in Manage Plugins; not enforced at runtime.
   */
  capabilities?: GeoLibrePluginCapability[];
  /**
   * Activate the plugin on startup when no saved plugin state overrides it.
   * Honored only for bundled drop-ins (public/plugins/<id>/), which are baked
   * into the build by the deployer and therefore as trusted as built-ins.
   * Ignored for plugins installed at runtime from zips or manifest URLs, so
   * third-party plugins cannot force themselves active.
   */
  activeByDefault?: boolean;
  /**
   * Declares that the plugin registers AI Assistant tools, so the assistant
   * can turn it on while it is off. Copied onto the exported plugin when it
   * does not declare its own. See {@link GeoLibrePlugin.assistant}.
   */
  assistant?: GeoLibrePluginAssistantInfo;
}

/**
 * Test whether a plugin supports the specified map renderer engine.
 * Defaults to `["maplibre"]` when `engines` is omitted or empty.
 */
export function isPluginEngineSupported(
  plugin: { readonly engines?: readonly MapRendererKind[] } | null | undefined,
  engine: MapRendererKind,
): boolean {
  const supported: readonly MapRendererKind[] =
    plugin?.engines && plugin.engines.length > 0 ? plugin.engines : ["maplibre"];
  return supported.includes(engine);
}
