import type { FeatureCollection } from "geojson";
import type { AttributeFieldType } from "../attribute-field-types";
import type { PrintLayoutConfig } from "../print-layout-config";
import type { AppParameter } from "../reactive-dataflow";
import type { LayerType } from "./constants";
import type {
  AttributeFormConfig,
  GeoLibreLayer,
  LayerCapabilities,
  LayerDescriptiveMetadata,
  LayerGroup,
  LayerJoin,
  LayerPopupConfig,
  LayerQuickFilter,
  LayerVirtualField,
} from "./layer";
import type { ProcessingModel, ProcessingRun } from "./processing";
import type { StoryMap } from "./storymap";
import type { LabelStyle, LayerStyle } from "./style";
import type {
  LegendConfig,
  MapGridLayout,
  MapRendererKind,
  MapViewState,
  OverviewMapConfig,
  ProjectPluginState,
  ProjectPreferences,
  SecondaryMapView,
} from "./view";

/** Column-count bounds for the Dashboard panel's widget grid. */
export const MIN_DASHBOARD_COLUMNS = 1;
export const MAX_DASHBOARD_COLUMNS = 6;
export const DEFAULT_DASHBOARD_COLUMNS = 2;

/** The chart a {@link DashboardWidget} draws. Mirrors the attribute Charts
 * panel's types so a widget reuses the same rendering. The `"indicator"` type
 * is a non-chart KPI tile (issue #1381). */
export type DashboardWidgetType =
  | "histogram"
  | "scatter"
  | "bar"
  | "line"
  | "box"
  | "pie"
  | "indicator"
  | "selector"
  | "list";

/** How a bar widget reduces its category groups. */
export type DashboardWidgetAggregation = "count" | "sum" | "mean";

/**
 * One chart in the Dashboard panel: a chart type bound to a layer and the
 * field(s) it plots. Which `field*`/`category`/`aggregation` keys apply depends
 * on `type` (histogram/line/box use `field`; scatter uses `xField`/`yField`;
 * bar uses `category` + `aggregation` and, for sum/mean, `valueField`). Unused
 * keys are simply ignored, so the record stays flat and easy to hand-edit.
 * Saved in the project file so a dashboard reopens with its widgets intact.
 */
/**
 * A saved map view in the Bookmarks panel. Mirrors `MapBookmark` from
 * maplibre-gl-components so the panel can load it unchanged.
 */
export interface ProjectBookmark {
  /** Unique within the project. */
  id: string;
  name: string;
  /** Camera center longitude, -180..180. */
  lng: number;
  /** Camera center latitude, -90..90. */
  lat: number;
  zoom: number;
  /** Camera tilt in degrees, 0..85. */
  pitch: number;
  /** Camera rotation in degrees. */
  bearing: number;
  /** Creation time, milliseconds since the epoch. */
  createdAt: number;
  /** The {@link ProjectBookmarkGroup} it belongs to; absent when ungrouped. */
  groupId?: string;
  /**
   * Host state captured with the view. GeoLibre stores `visibleLayerIds`
   * (the layers to show when the bookmark is opened).
   */
  extra?: Record<string, unknown>;
}

/** A folder in the Bookmarks panel. Folders do not nest. */
export interface ProjectBookmarkGroup {
  id: string;
  name: string;
  /** Whether the folder is collapsed in the panel. */
  collapsed: boolean;
}

export interface DashboardWidget {
  /** Stable id, unique within the project (React key and store key). */
  id: string;
  /** The layer whose features feed this widget. */
  layerId: string;
  /** The chart to draw. */
  type: DashboardWidgetType;
  /** Optional custom title; the panel derives a label from the fields if absent. */
  title?: string;
  /** Optional hex color (`#rgb`/`#rrggbb`) for the chart's marks. Single-series
   * charts use it as the series color; bar/pie use it as the base of a
   * monochromatic ramp. Defaults to the theme primary / multi-color palette. */
  color?: string;
  /** Value field for histogram/line/box. */
  field?: string;
  /** X-axis field for scatter. */
  xField?: string;
  /** Y-axis field for scatter. */
  yField?: string;
  /** Number of bins for a histogram. */
  bins?: number;
  /** Category field for a bar chart. */
  category?: string;
  /** Aggregation for a bar chart (default `count`). */
  aggregation?: DashboardWidgetAggregation;
  /** Value field a bar chart's sum/mean reduces (ignored for `count`). */
  valueField?: string;
  /** Indicator widget: aggregation function for the KPI value (issue #1381).
   * Extends bar aggregation with min, max, and median. */
  indicatorAggregation?: IndicatorAggregation;
  /** Indicator widget: optional prefix (e.g. "€", "$"). */
  prefix?: string;
  /** Indicator widget: optional suffix (e.g. " kg", " ha"). */
  suffix?: string;
  /** Selector widget: whether multiple values can be picked (default false). */
  multiple?: boolean;
  /** List widget: columns to display. */
  listFields?: string[];
  /** List widget: field to sort by. */
  sortBy?: string;
  /** List widget: sort direction (default "desc"). */
  sortDir?: "asc" | "desc";
  /** List widget: max rows to show (default 20). */
  limit?: number;
}

/** Aggregation functions for indicator widgets (issue #1381). Extends the bar
 * widget aggregation with min, max, and median. */
export type IndicatorAggregation = "count" | "sum" | "mean" | "min" | "max" | "median";

/**
 * What slice of a layer's styling a Style Manager entry captures (issue #1294).
 *
 * - `"style"`: the layer's complete {@link LayerStyle} snapshot.
 * - `"symbol"`: fill/stroke/marker/pattern symbology only, so it can restyle a
 *   layer without touching its labels or renderer configuration.
 * - `"labels"`: the {@link LabelStyle} block only.
 * - `"ramp"`: the color ramp + classification settings only (ramp name, class
 *   count, classification scheme), independent of the attribute the target
 *   layer classifies on.
 */
export type StyleLibraryEntryKind = "style" | "symbol" | "labels" | "ramp";

/**
 * One saved, reusable style in the Style Manager library (issue #1294). The
 * payload is a {@link LayerStyle} subset chosen by {@link kind}; applying an
 * entry merges that subset onto the target layer's style. Entries live either
 * in the app-level library (persisted across projects) or embedded in a
 * project file's `styleLibrary` array.
 */
export interface StyleLibraryEntry {
  /** Stable id, used as the IndexedDB/store key; upserts overwrite by id. */
  id: string;
  /** Display name shown in the Style Manager. */
  name: string;
  /** Which style subset {@link style} carries. */
  kind: StyleLibraryEntryKind;
  /** Free-form tags for filtering the library. */
  tags: string[];
  /** The saved {@link LayerStyle} subset (see {@link kind}). */
  style: Partial<LayerStyle>;
  /** ISO timestamp of the last save; empty for built-in presets. */
  updatedAt: string;
}

/**
 * One saved, re-addable layer in the Layer Library (issue #1520) — the "My
 * Data" section of the Browser panel. Stores the layer's **source
 * specification** plus its full presentation state (style, labels, filters,
 * joins, virtual fields, attribute form), deliberately *not* the data, so the
 * library stays small and an entry always reflects the current contents of its
 * source.
 *
 * The exception is a layer whose features exist only in memory (drawn features,
 * processing output) or in a local file: those have no re-fetchable source, so
 * their features are embedded in {@link geojson} behind a size cap. See
 * `layer-library.ts` for how an entry is captured and re-added.
 */
export interface LayerLibraryEntry {
  /** Stable id, used as the IndexedDB/store key; upserts overwrite by id. */
  id: string;
  /** Display name shown in the Browser panel's My Data section. */
  name: string;
  /** ISO timestamp of the last save. */
  addedAt: string;
  /** The layer type to recreate ({@link GeoLibreLayer.type}). */
  layerType: LayerType;
  /** The MapLibre/plugin source spec to recreate the layer from. */
  source: Record<string, unknown>;
  /** The saved layer's complete {@link LayerStyle} (labels included). */
  style: LayerStyle;
  /** Layer opacity in [0, 1]. */
  opacity: number;
  /** The layer metadata the renderers and plugin sync modules key off. */
  metadata: Record<string, unknown>;
  /** Absolute local path, for a layer read from a file on disk. */
  sourcePath?: string;
  /** Persistent attribute joins to reapply. */
  joins?: LayerJoin[];
  /** Expression-backed virtual fields to reapply. */
  virtualFields?: LayerVirtualField[];
  /** Per-field edit-widget/constraint configuration to reapply. */
  attributeForm?: AttributeFormConfig;
  /** Declared attribute field types to reapply, as on {@link GeoLibreLayer.fieldTypes}. */
  fieldTypes?: Record<string, AttributeFieldType>;
  /** Popup/tooltip design to reapply. */
  popup?: LayerPopupConfig;
  /** Explicit UI capability flags (such as `{ export: false }`) to reapply. */
  capabilities?: LayerCapabilities;
  /** User-authored catalog metadata to reapply. */
  descriptiveMetadata?: LayerDescriptiveMetadata;
  /**
   * Embedded features, present only for a layer whose source cannot be
   * re-read (in-memory features) or whose local file may be unavailable.
   */
  geojson?: FeatureCollection;
  /**
   * True when the entry can only be re-added by a host that can read
   * {@link sourcePath} — i.e. its features were too large to embed, so the
   * desktop app must re-read the file and the browser build cannot.
   */
  needsLocalFile?: boolean;
}

/** One saved template in the Template Library. */
export interface ProjectTemplateEntry {
  id: string;
  name: string;
  description?: string;
  project: GeoLibreProject;
  createdAt: string;
  updatedAt: string;
}

export interface GeoLibreProject {
  id?: string;
  version: string;
  name: string;
  mapView: MapViewState;
  basemapStyleUrl: string;
  basemapVisible: boolean;
  basemapOpacity: number;
  /** Custom colour for the Blank background. Null uses the current theme default. */
  blankBackgroundColor?: string | null;
  /**
   * Language of the basemap's place labels: `"auto"` (the interface
   * language, the default when omitted), `"style"` (as the style defines
   * them) or a BCP-47 tag such as `"it"`.
   */
  basemapLabelLanguage?: string;
  layers: GeoLibreLayer[];
  /**
   * Layer selected in the Layers panel when the project was saved. Omitted by
   * legacy projects; `null` deliberately restores no active layer.
   */
  selectedLayerId?: string | null;
  /** Named folders that organize the flat `layers` list in the layer panel. */
  layerGroups?: LayerGroup[];
  styles: Record<string, LayerStyle>;
  preferences: ProjectPreferences;
  plugins?: ProjectPluginState;
  /** User customizations for the Print Layout legend. */
  legend?: LegendConfig;
  /**
   * Print Layout composer settings (title, page size, orientation, blocks,
   * atlas). Omitted while the composer is untouched, so projects that never
   * opened it are unaffected (GeoLibre discussion #1992).
   */
  printLayout?: PrintLayoutConfig;
  storymap?: StoryMap;
  /** Saved processing pipelines (batch/model chaining; issue #344). */
  models?: ProcessingModel[];
  /** Recorded processing tool runs (Processing History; issue #1292). */
  processingHistory?: ProcessingRun[];
  /**
   * Object-Based Analysis workbench state and run provenance (issue #3053):
   * settings, classes, and the tool calls, parameters, seeds and engine
   * versions behind the last segmentation, measurement and classification.
   * A versioned JSON object owned by the desktop app; omitted until the
   * workbench is used.
   */
  obia?: Record<string, unknown>;
  /** Saved Dashboard panel chart widgets (issue #401). */
  widgets?: DashboardWidget[];
  /** Project-level reactive controls (sliders, dropdowns, toggles, date ranges, AOI) for parameterized apps. */
  appParameters?: AppParameter[];
  /**
   * Saved map views (the Bookmarks panel), in panel order. Omitted when there
   * are none. Before #2869 these lived only in the browser's localStorage.
   */
  bookmarks?: ProjectBookmark[];
  /** Folders the {@link bookmarks} are organized into. Omitted when none. */
  bookmarkGroups?: ProjectBookmarkGroup[];
  /** Number of columns in the Dashboard widget grid; omitted when default. */
  dashboardColumns?: number;
  /**
   * Multi-map grid layout; omitted (single 1x1 pane) for default projects so
   * legacy readers and single-map files are unaffected.
   */
  mapLayout?: MapGridLayout;
  /**
   * Secondary map panes (everything past the primary pane). Omitted when the
   * grid is a single pane. The primary pane uses the top-level `mapView` /
   * `basemap*` fields.
   */
  secondaryMapViews?: SecondaryMapView[];
  /** User-entered label for the primary pane; omitted when empty. */
  primaryMapLabel?: string;
  /** Optional on-map overview / minimap configuration; omitted when default. */
  overviewMap?: OverviewMapConfig;
  /**
   * Which engine draws the primary map area (issue #2217). Omitted for the
   * default 2D map, so every project written before this existed — and every
   * project that never leaves MapLibre — is byte-identical to before. A project
   * saved as `"cesium"` reopens directly on the 3D globe.
   *
   * This is independent of {@link mapLayout}: a 1x1 workspace can be either
   * renderer, and a multi-pane grid can still mix the two through each pane's
   * {@link SecondaryMapView.viewKind}.
   */
  primaryRenderer?: MapRendererKind;
  /**
   * Project-scoped Style Manager entries (issue #1294), so a project can carry
   * its reusable styles to teammates. Omitted when empty; the app-level
   * library is persisted outside the project file and never serialized here.
   */
  styleLibrary?: StyleLibraryEntry[];
  /** Anchored review comments on map points or features (issue #1518). */
  comments?: ProjectComment[];
  /**
   * Interaction state applied when the project opens: the Identify target and
   * which map controls and toolbar panels start shown (issue #2688). Written by
   * the Python `geolibre` package from `set_identify` / `show_control`, so a
   * saved or HTML-exported notebook map opens the way it was set up. Omitted
   * by default; the app keeps what it loaded and writes it back unchanged.
   */
  interaction?: ProjectInteraction;
  metadata: Record<string, unknown>;
}

/**
 * Startup interaction state carried by a project (see
 * {@link GeoLibreProject.interaction}).
 */
export interface ProjectInteraction {
  /**
   * Identify target on open: a layer id, `"all"` for every visible queryable
   * layer, a list of layer ids to identify only those, or `null` for off.
   */
  identify?: string | string[] | null;
  /**
   * Map control or toolbar panel name (`"search"`, `"bookmark"`, `"globe"`,
   * ...) to whether it starts shown, or to a {@link ProjectControlSetting}
   * that also carries the control's options. Unknown names are ignored on open.
   */
  controls?: Record<string, boolean | ProjectControlSetting>;
}

/**
 * A control's startup state with options, for example
 * `{ "visible": true, "collapsed": true, "distanceUnit": "feet" }` for the
 * Measure panel (issue #3241). Measure takes `collapsed`, `distanceUnit` and
 * `areaUnit`; Minimap takes `collapsed`, `zoomOffset`, `width` and `height`.
 */
export interface ProjectControlSetting {
  /** Whether the control starts shown. */
  visible: boolean;
  /** Control-specific options; the app validates them when it applies them. */
  [option: string]: string | number | boolean;
}

export type CommentAnchor =
  | { type: "point"; lngLat: [number, number] }
  | { type: "feature"; layerId: string; featureId: string | number; lngLat?: [number, number] };

export interface CommentAuthor {
  name: string;
  color: string;
}

export interface CommentReply {
  id: string;
  author: CommentAuthor;
  body: string;
  createdAt: string;
}

export interface ProjectComment {
  id: string;
  anchor: CommentAnchor;
  author: CommentAuthor;
  body: string;
  createdAt: string;
  resolved: boolean;
  replies: CommentReply[];
}

export interface RecentProjectEntry {
  path: string;
  name: string;
  openedAt: string;
}

/**
 * Size at or above which a local vector file is read through DuckDB instead of
 * the in-memory JavaScript readers, and the feature count above which the user
 * is asked before every feature is materialized as GeoJSON.
 *
 * These live in core so the desktop loaders (`duckdb-vector-guard.ts`) and the
 * Add Vector Layer panel (`@geolibre/plugins`, which configures the
 * `maplibre-gl-vector` control's `autoThreshold`) switch strategy at the *same*
 * numbers. Before they were unified the two entry points disagreed — the panel
 * tiled at 25 MB / 50k while drag-and-drop stayed in memory to 100 MB — so the
 * same file behaved differently depending on how it was added, and no single
 * number could be documented.
 */
export const DUCKDB_VECTOR_ROUTE_BYTES = 100 * 1024 * 1024; // 100 MB
export const DUCKDB_VECTOR_FEATURE_WARN_COUNT = 100_000;

/** A collection whose coordinates cannot be WGS84 longitude/latitude. */
export interface NonGeographicCoordinates {
  /** How many coordinates were inspected. */
  sampled: number;
  /** The largest |x| seen — a longitude may not exceed 180. */
  maxAbsX: number;
  /** The largest |y| seen — a latitude may not exceed 90. */
  maxAbsY: number;
}

const MAX_WGS84_LON = 180;
const MAX_WGS84_LAT = 90;

/**
 * Detect a collection that declares (or is assumed to be) WGS84 but carries
 * projected coordinates — the failure mode where a layer loads cleanly, appears
 * in the Layers panel, and renders nowhere because its "longitude" is a easting
 * in metres or feet.
 *
 * GeoLibre honours whatever CRS a file declares, so a file that declares
 * `CRS84`/`GCS_WGS_1984` while holding State Plane or Albers coordinates is
 * passed through untouched and lands off the map with no error. Callers use
 * this to warn instead of failing silently; it does not guess the true CRS,
 * which only the user knows.
 *
 * Sampling stops at `sampleLimit` coordinates: out-of-range values are a
 * property of the whole file, so a prefix is enough and a 3-million-coordinate
 * collection is not walked twice.
 *
 * @returns Details when a coordinate is out of geographic range, else null.
 */
export function detectNonGeographicCoordinates(
  geojson: GeoJSON.FeatureCollection | undefined,
  sampleLimit = 1000,
): NonGeographicCoordinates | null {
  if (!geojson?.features?.length) return null;
  let sampled = 0;
  let maxAbsX = 0;
  let maxAbsY = 0;
  let offending = false;

  const visit = (coords: unknown): void => {
    if (sampled >= sampleLimit || !Array.isArray(coords)) return;
    if (typeof coords[0] === "number" && typeof coords[1] === "number") {
      const x = Math.abs(coords[0]);
      const y = Math.abs(coords[1]);
      sampled += 1;
      // Gated on finiteness for the same reason as `offending` below: an
      // Infinity would otherwise be reported as the offending magnitude in the
      // warning, hiding the real out-of-range value.
      if (Number.isFinite(x) && x > maxAbsX) maxAbsX = x;
      if (Number.isFinite(y) && y > maxAbsY) maxAbsY = y;
      // NaN/Infinity are a different defect (a broken file, not a CRS mismatch),
      // so only finite out-of-range values count.
      if (Number.isFinite(x) && Number.isFinite(y) && (x > MAX_WGS84_LON || y > MAX_WGS84_LAT)) {
        offending = true;
      }
      return;
    }
    for (const part of coords) {
      if (sampled >= sampleLimit) return;
      visit(part);
    }
  };

  for (const feature of geojson.features) {
    if (sampled >= sampleLimit) break;
    const geometry = feature?.geometry as {
      coordinates?: unknown;
      geometries?: { coordinates?: unknown }[];
    } | null;
    // A GeometryCollection holds its coordinates one level down, under
    // `geometries[]`, so it has no `coordinates` of its own to visit.
    if (geometry?.coordinates !== undefined) visit(geometry.coordinates);
    else if (Array.isArray(geometry?.geometries)) {
      for (const member of geometry.geometries) {
        if (sampled >= sampleLimit) break;
        if (member?.coordinates !== undefined) visit(member.coordinates);
      }
    }
  }

  return offending ? { sampled, maxAbsX, maxAbsY } : null;
}
