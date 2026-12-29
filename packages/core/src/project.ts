import { normalizeGeoEditorSettings } from "./geo-editor-settings";
import { normalizeArcgisWkid } from "./arcgis-projection";
import { normalizeMapCrs } from "./map-crs";
import { normalizeCesiumBasemap } from "./cesium-imagery";
import { parseCesiumIonAssetId } from "./cesium-ion";
import { redactUrlCredentials } from "./credentials";
import { isFetchedGeoJson } from "./remote-geojson";
import { materializeLayerGeoJson } from "./vector-dataset-store";
import { normalizeAppParameters, normalizeLayerDerivation } from "./reactive-dataflow";
import { normalizeStoryChapterDurationSeconds } from "./storymap-duration";
import { v4 as uuidv4 } from "uuid";
import {
  DEFAULT_BASEMAP,
  DEFAULT_LAYER_STYLE,
  DEFAULT_LEGEND_CONFIG,
  DEFAULT_PROJECT_PREFERENCES,
  DEFAULT_DASHBOARD_COLUMNS,
  DEFAULT_MAP_GRID_LAYOUT,
  DEFAULT_OVERVIEW_MAP_CONFIG,
  DEFAULT_PRIMARY_RENDERER,
  OVERVIEW_MAP_HEIGHT_BOUNDS,
  OVERVIEW_MAP_WIDTH_BOUNDS,
  OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS,
  DEFAULT_STORY_MAP,
  LAYER_TYPES,
  MAX_DASHBOARD_COLUMNS,
  MAX_MAP_GRID_DIM,
  MIN_DASHBOARD_COLUMNS,
  PROJECT_VERSION,
  type AppParameter,
  type DashboardWidget,
  type ProjectBookmark,
  type ProjectBookmarkGroup,
  type DashboardWidgetAggregation,
  type DashboardWidgetType,
  type GeoLibreLayer,
  type GeoLibreProject,
  type IndicatorAggregation,
  type LayerGroup,
  type LayerQuickFilter,
  type LayerStyle,
  type LegendConfig,
  type LegendCustomEntry,
  type LegendCustomItem,
  type LegendItemOverride,
  type MapGridLayout,
  type MapRendererKind,
  type MapScaleUnit,
  type MapViewState,
  type OverviewMapConfig,
  type OverviewMapDatasetMode,
  type OverviewMapPosition,
  MAX_PROCESSING_HISTORY,
  type ModelGraphEdge,
  type ModelGraphNode,
  type ModelGraphNodeKind,
  type ModelToolProvider,
  type ProcessingModel,
  type ProcessingModelGraph,
  type ProcessingRun,
  type ProcessingRunKind,
  type SecondaryLayerStyleOverride,
  type SecondaryMapView,
  type ProcessingModelStep,
  type ProjectPluginControlPosition,
  type ProjectPluginState,
  type ProjectPreferences,
  type RuntimeEnvironmentVariable,
  type StoryChapter,
  type StoryChapterAlignment,
  type StoryChapterAnimation,
  type StoryInsetPosition,
  type StoryLayerOpacityChange,
  type StoryMap,
  type StorySlideMode,
  type StyleLibraryEntry,
  type CommentAnchor,
  type CommentAuthor,
  type CommentReply,
  type ProjectComment,
  type ProjectControlSetting,
  type ProjectInteraction,
} from "./types";
import { DEFAULT_LAYER_GROUP_OPACITY, normalizeGroupContiguity } from "./layer-groups";
import { normalizeStyleLibraryEntries } from "./style-library";
import { normalizeLayerCapabilities } from "./capabilities";
import { normalizeSavedViewMetadata, supportsServerSavedViews } from "./saved-views";
import { withRasterSourceDefaults } from "./raster-source-defaults";
import { validateMapExpression } from "./expressions";
import { normalizeLayerDescriptiveMetadata } from "./layer-descriptive-metadata";
import { normalizeLayerConnection } from "./layer-connection";
import {
  layerPersistedInProjectSave,
  PROCESSING_OUTPUT_METADATA_KEY,
  withoutProcessingOutputMetadata,
} from "./processing-output-status";
import {
  createDefaultPrintLayout,
  isDefaultPrintLayout,
  normalizePrintLayoutConfig,
  scrubPrintLayoutForLayers,
  type PrintLayoutConfig,
} from "./print-layout-config";
import { normalizeCrsTransformAccuracyThreshold } from "./crs-transform";
import { getEllipsoid } from "./ellipsoids";
import {
  scrubOverviewMapLayerRefs,
  scrubSecondaryPaneLayerVisibility,
  scrubStorymapLayerRefs,
} from "./store/layer-removal";
import { normalizeQuickFilters } from "./quick-filters";
import { normalizeSecondaryLayerStyleOverride } from "./secondary-pane";
import { normalizeGeocodingLocator } from "./geocoding";
import {
  DEFAULT_BASEMAP_LABEL_LANGUAGE,
  normalizeBasemapLabelLanguage,
} from "./basemap-label-language";
import {
  scrubWidgetsForRemovedLayers,
  scrubCommentsForRemovedLayers,
  scrubLegendForRemovedLayers,
} from "./layer-ref-scrub";

/** Placeholder name a project carries before the user names it. */
export const DEFAULT_PROJECT_NAME = "Untitled Project";

export interface CreateProjectOptions {
  basemapStyleUrl?: string;
  mapView?: MapViewState;
  /** Celestial body the project describes; defaults to Earth when omitted. */
  ellipsoidId?: string;
}

export function normalizeBlankBackgroundColor(value: unknown): string | null {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
}

export function createDefaultMapView(): MapViewState {
  return {
    center: [-100, 40],
    zoom: 2,
    bearing: 0,
    pitch: 0,
  };
}

export function createEmptyProject(
  name = DEFAULT_PROJECT_NAME,
  options: CreateProjectOptions = {},
): GeoLibreProject {
  return {
    version: PROJECT_VERSION,
    name,
    mapView: options.mapView ?? createDefaultMapView(),
    basemapStyleUrl: options.basemapStyleUrl ?? DEFAULT_BASEMAP,
    basemapVisible: true,
    basemapOpacity: 1,
    blankBackgroundColor: null,
    layers: [],
    layerGroups: [],
    styles: {},
    // A copy, never the shared constant: a caller that edits the new project's
    // preferences — `project.preferences.map.cesiumBasemap = …` — would
    // otherwise rewrite the app-wide defaults for the rest of the process, and
    // every later "what is the default" read would answer with its edit.
    preferences: {
      ...DEFAULT_PROJECT_PREFERENCES,
      map: {
        ...DEFAULT_PROJECT_PREFERENCES.map,
        ...(options.ellipsoidId ? { ellipsoidId: getEllipsoid(options.ellipsoidId).id } : {}),
      },
    },
    legend: { ...DEFAULT_LEGEND_CONFIG },
    comments: [],
    metadata: {},
  };
}

/**
 * GeoJSON `type` values that mark a subtree as feature data rather than project
 * structure. Everything under one of these is written compactly by
 * {@link serializeProject}.
 */
const GEOJSON_TYPES = new Set([
  "FeatureCollection",
  "Feature",
  "GeometryCollection",
  "Point",
  "MultiPoint",
  "LineString",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
]);

/** One level of indentation in a serialized project. */
const PROJECT_INDENT = "  ";

/**
 * Whether a value is a GeoJSON feature, geometry, or collection.
 *
 * Decided from the `type` string alone, so this is an implicit contract on the
 * project schema: no field may store a non-GeoJSON object under a `type` of one
 * of the nine {@link GEOJSON_TYPES} names, or it would silently be written
 * compact as if it were feature data. Nothing in `types.ts` does today; a new
 * field that wants one of those names (a drawing-tool or geometry-filter config,
 * say) needs a different discriminator.
 */
function isGeoJsonValue(value: object): boolean {
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && GEOJSON_TYPES.has(type);
}

/**
 * Serialize a value exactly as `JSON.stringify(value, null, 2)` would, except
 * that GeoJSON features, geometries and collections are written compactly on a
 * single line.
 *
 * Coordinate arrays are never hand-edited, but indenting them costs roughly
 * three bytes of whitespace for every one byte of data: a project embedding
 * 13,000 features weighed 179 MB pretty-printed and 54 MB compact
 * (GeoLibre#1829), which is the difference between reopening and running the
 * tab out of memory. The surrounding project structure stays indented so the
 * file is still readable and diffs still make sense.
 *
 * @param value Value to serialize.
 * @param depth Current nesting depth, driving the indent width.
 * @param key Property name (or stringified array index) this value sits under,
 *   `""` at the root — the argument `JSON.stringify` passes to `toJSON`.
 * @param ancestors Containers currently open on the recursion stack, used to
 *   detect cycles.
 * @param presets Objects whose serialized text is already known at the depth
 *   they sit at, written verbatim instead of being walked again. Used by
 *   {@link serializeProjectWithLayerCache} to splice in cached layers.
 * @returns The serialized text, or undefined for values `JSON.stringify` also
 *   drops (undefined, functions, symbols).
 */
function serializeProjectValue(
  value: unknown,
  depth: number,
  key: string,
  ancestors: Set<object>,
  presets?: ReadonlyMap<object, string>,
): string | undefined {
  if (presets !== undefined && value !== null && typeof value === "object") {
    const preset = presets.get(value);
    if (preset !== undefined) return preset;
  }
  if (value !== null && typeof value === "object") {
    // Honor the toJSON hook the way JSON.stringify does, so a value that
    // replaces itself is inspected in its replaced form. It receives the same
    // key JSON.stringify would pass, since a custom hook may branch on it.
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      value = (toJSON as (key: string) => unknown).call(value, key);
    }
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  // A boxed Number/String/Boolean writes as its primitive rather than as an
  // object, the way JSON.stringify unwraps it.
  if (value instanceof Number || value instanceof String || value instanceof Boolean) {
    return JSON.stringify(value);
  }
  // Feature data: hand the whole subtree to JSON.stringify with no spacing.
  if (isGeoJsonValue(value)) return JSON.stringify(value);

  // A cycle would recurse until the stack overflowed, and the RangeError that
  // raises is indistinguishable from the string-length cap the save path reads
  // as "project too large". Fail the way JSON.stringify does instead. Only the
  // open ancestors are tracked, so a value referenced twice side by side (not a
  // cycle) still serializes.
  if (ancestors.has(value)) throw new TypeError("Converting circular structure to JSON");
  ancestors.add(value);
  try {
    const pad = PROJECT_INDENT.repeat(depth + 1);
    const closePad = PROJECT_INDENT.repeat(depth);
    if (Array.isArray(value)) {
      if (value.length === 0) return "[]";
      // Indexed rather than mapped so a sparse array's holes are visited: like
      // an unserializable entry, a hole becomes null, matching JSON.stringify.
      const entries = Array.from(
        { length: value.length },
        (_unused, index) =>
          serializeProjectValue(value[index], depth + 1, String(index), ancestors, presets) ??
          "null",
      );
      return `[\n${pad}${entries.join(`,\n${pad}`)}\n${closePad}]`;
    }
    const entries: string[] = [];
    for (const [entryKey, entry] of Object.entries(value)) {
      const serialized = serializeProjectValue(entry, depth + 1, entryKey, ancestors, presets);
      // An unserializable object value is omitted, matching JSON.stringify.
      if (serialized === undefined) continue;
      entries.push(`${JSON.stringify(entryKey)}: ${serialized}`);
    }
    if (entries.length === 0) return "{}";
    return `{\n${pad}${entries.join(`,\n${pad}`)}\n${closePad}}`;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Serialize a project to `.geolibre.json` text: indented project structure with
 * compact (unindented) embedded GeoJSON. See {@link serializeProjectValue} for
 * why the two halves are formatted differently.
 *
 * @param project Project to serialize.
 * @returns The file contents to write.
 */
export function serializeProject(project: GeoLibreProject): string {
  return (
    serializeProjectValue(
      { ...project, layers: project.layers.map(portableLayer) },
      0,
      "",
      new Set(),
    ) ?? "null"
  );
}

/**
 * Per-layer serialized text kept across {@link serializeProjectWithLayerCache}
 * calls, keyed by the layer record each entry was built from. A `WeakMap`, so a
 * layer the store has replaced or removed drops its text with it.
 */
export type ProjectLayerSerializationCache = WeakMap<object, { index: number; text: string }>;

/** Create an empty {@link ProjectLayerSerializationCache}. */
export function createProjectLayerSerializationCache(): ProjectLayerSerializationCache {
  return new WeakMap();
}

/**
 * Serialize a project exactly as {@link serializeProject} does, reusing the
 * text of every layer whose source record is unchanged since an earlier call.
 *
 * Feature data lives inside layer records, so re-stringifying every layer on
 * each autosave costs megabytes of main-thread work for a project with large
 * GeoJSON layers — even when only the camera moved (GeoLibre#2633). The store
 * replaces a layer object whenever it changes, so object identity is a sound
 * cache key: a camera move reuses every layer, and an edit to one layer
 * re-serializes only that one.
 *
 * `layerSources[i]` must be the record `project.layers[i]` was derived from
 * (e.g. the store's `layers`, before `projectFromStore` prepared them), and that
 * derivation must depend on the record alone — as `buildProjectSnapshot`'s does
 * — or a cached entry could outlive a change it should have reflected. When the
 * two arrays differ in length the cache is bypassed rather than trusted.
 *
 * @param project Project to serialize, as built from `layerSources`.
 * @param layerSources Immutable source record for each entry of
 *   `project.layers`, in the same order, used as the cache key.
 * @param cache Cache shared between calls; see
 *   {@link createProjectLayerSerializationCache}.
 * @returns The same text {@link serializeProject} returns for `project`.
 */
export function serializeProjectWithLayerCache(
  project: GeoLibreProject,
  layerSources: readonly object[],
  cache: ProjectLayerSerializationCache,
): string {
  const steps = serializeProjectWithLayerCacheSteps(project, layerSources, cache);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Time a main-thread serialization slice may run before it yields (ms). */
const SERIALIZE_SLICE_MS = 8;

/** Resolve on a macrotask, letting input and paint run in between slices. */
function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * {@link serializeProjectWithLayerCache} that hands the main thread back
 * between layers, so autosave on a project with several large layers is many
 * short tasks instead of one 300-400 ms freeze (GeoLibre#2869).
 *
 * The cache makes a camera move free, so the cost lands on the first autosave
 * and on edits to a big layer: each layer that misses the cache is serialized
 * in its own slice, and the thread is released once a slice has run longer than
 * a few milliseconds. A single huge layer is still one slice. The result is
 * identical to the synchronous call. `project` and `layerSources` must not be
 * mutated while this runs; the store replaces records rather than editing them,
 * so a snapshot taken from it stays valid.
 *
 * @param project Project to serialize, as built from `layerSources`.
 * @param layerSources Immutable source record for each entry of
 *   `project.layers`, in the same order, used as the cache key.
 * @param cache Cache shared between calls.
 * @param yieldFn Hands the thread back; replaced in tests.
 * @returns The same text {@link serializeProject} returns for `project`.
 */
export async function serializeProjectWithLayerCacheAsync(
  project: GeoLibreProject,
  layerSources: readonly object[],
  cache: ProjectLayerSerializationCache,
  yieldFn: () => Promise<void> = yieldToMainThread,
): Promise<string> {
  const steps = serializeProjectWithLayerCacheSteps(project, layerSources, cache);
  let sliceStart = Date.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (Date.now() - sliceStart >= SERIALIZE_SLICE_MS) {
      await yieldFn();
      sliceStart = Date.now();
    }
  }
}

/** Shared body of the sync and async serializers; yields once per layer text built. */
function* serializeProjectWithLayerCacheSteps(
  project: GeoLibreProject,
  layerSources: readonly object[],
  cache: ProjectLayerSerializationCache,
): Generator<void, string, void> {
  if (layerSources.length !== project.layers.length) return serializeProject(project);
  // Presets are keyed by layer object, so a record listed twice would get one
  // index's text in both places. The store never does that; bypass if it does.
  if (new Set(project.layers).size !== project.layers.length) return serializeProject(project);
  const layers: GeoLibreLayer[] = new Array(project.layers.length);
  const presets = new Map<object, string>();
  for (let index = 0; index < project.layers.length; index += 1) {
    const rawLayer = project.layers[index];
    const source = layerSources[index];
    const cached = cache.get(source);
    // The layer is serialized under its array index as the key (a `toJSON`
    // hook would see it), so text is reused only at the index it was built for.
    // Check the cache BEFORE calling `portableLayer` so cache hits on
    // out-of-store dataset-backed layers never materialize GeoJSON.
    let text = cached?.index === index ? cached.text : undefined;
    if (text !== undefined) {
      layers[index] = rawLayer;
      presets.set(rawLayer, text);
    } else {
      const portable = portableLayer(rawLayer);
      layers[index] = portable;
      // Depth 2: the root object is depth 0 and its `layers` array depth 1.
      text = serializeProjectValue(portable, 2, String(index), new Set()) ?? "null";
      cache.set(source, { index, text });
      presets.set(portable, text);
      yield;
    }
  }
  return serializeProjectValue({ ...project, layers }, 0, "", new Set(), presets) ?? "null";
}

function clampOpacity(value: unknown, fallback = 1): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : fallback;
}

const KNOWN_LAYER_TYPES = new Set<string>(LAYER_TYPES);

export type ProjectDiagnosticSeverity = "error" | "warning";

export type ProjectDiagnosticCode =
  | "invalid-json"
  | "invalid-root"
  | "missing-required-field"
  | "invalid-field-type"
  | "value-clamped"
  | "value-normalized"
  | "field-dropped"
  | "legacy-migrated"
  | "unknown-layer-type"
  | "entry-dropped"
  | "dangling-reference";

export interface ProjectDiagnostic {
  severity: ProjectDiagnosticSeverity;
  code: ProjectDiagnosticCode;
  /** JSON path identifying the field or entry (for example `"$.layers[0].opacity"`). */
  path: string;
  message: string;
}

export type ParseProjectResult =
  | {
      ok: true;
      project: GeoLibreProject;
      diagnostics: ProjectDiagnostic[];
      warnings: ProjectDiagnostic[];
      errors: [];
    }
  | {
      ok: false;
      project: null;
      diagnostics: ProjectDiagnostic[];
      warnings: ProjectDiagnostic[];
      errors: ProjectDiagnostic[];
    };

function buildParsedProject(data: Partial<GeoLibreProject>): GeoLibreProject {
  const layerGroups = normalizeLayerGroups(data.layerGroups);
  const validGroupIds = new Set(layerGroups.map((g) => g.id));
  const rawLayers = Array.isArray(data.layers)
    ? data.layers.filter(
        (item): item is GeoLibreLayer =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      )
    : [];
  const layers = rawLayers
    .map(normalizeLayer)
    .map((layer) =>
      layer.groupId && !validGroupIds.has(layer.groupId) ? { ...layer, groupId: undefined } : layer,
    );
  const selectedLayerId =
    data.selectedLayerId === null
      ? null
      : typeof data.selectedLayerId === "string" &&
          layers.some((layer) => layer.id === data.selectedLayerId)
        ? data.selectedLayerId
        : undefined;
  const basemapStyleUrl = data.basemapStyleUrl ?? DEFAULT_BASEMAP;
  const basemapVisible = typeof data.basemapVisible === "boolean" ? data.basemapVisible : true;
  const basemapOpacity = clampOpacity(data.basemapOpacity, 1);
  const blankBackgroundColor = normalizeBlankBackgroundColor(data.blankBackgroundColor);
  const basemapLabelLanguage = normalizeBasemapLabelLanguage(data.basemapLabelLanguage);
  // Secondary panes already go through normalizeMapViewState; the primary
  // camera must too so a hand-edited project cannot store an out-of-range
  // view that MapLibre would silently clamp, leaving saved state wrong.
  const mapView = normalizeMapViewState(data.mapView);
  const { mapLayout, secondaryMapViews } = resolveMapGrid(
    normalizeMapLayout(data.mapLayout),
    normalizeSecondaryMapViews(data.secondaryMapViews),
    { mapView },
  );
  const styleLibrary = normalizeStyleLibraryEntries(data.styleLibrary);
  const parsedComments = normalizeProjectComments(data.comments);
  const parsedInteraction = normalizeProjectInteraction(data.interaction);
  const parsedOverviewMap = normalizeOverviewMapConfig(data.overviewMap);
  return {
    version: data.version!,
    name: data.name!,
    mapView,
    basemapStyleUrl,
    basemapVisible,
    basemapOpacity,
    blankBackgroundColor,
    ...(basemapLabelLanguage !== DEFAULT_BASEMAP_LABEL_LANGUAGE ? { basemapLabelLanguage } : {}),
    layers,
    ...(selectedLayerId !== undefined ? { selectedLayerId } : {}),
    ...(layerGroups.length > 0 ? { layerGroups } : {}),
    styles: data.styles ?? {},
    preferences: normalizeProjectPreferences(data.preferences),
    plugins: normalizeProjectPlugins(data.plugins) ?? undefined,
    legend: normalizeLegendConfig(data.legend),
    printLayout: normalizePrintLayoutConfig(data.printLayout) ?? undefined,
    storymap: normalizeStoryMap(data.storymap) ?? undefined,
    models: normalizeModels(data.models) ?? undefined,
    processingHistory: normalizeProcessingHistory(data.processingHistory) ?? undefined,
    obia: normalizeObiaWorkbench(data.obia) ?? undefined,
    widgets: normalizeWidgets(data.widgets) ?? undefined,
    appParameters: normalizeAppParameters(data.appParameters) ?? undefined,
    ...bookmarkFields(data.bookmarks, data.bookmarkGroups),
    ...(data.dashboardColumns === undefined
      ? {}
      : { dashboardColumns: normalizeDashboardColumns(data.dashboardColumns) }),
    // Only persist the grid when it is larger than a single pane, so default
    // single-map projects serialize byte-identically to before this feature.
    ...(mapLayout.rows * mapLayout.cols > 1
      ? {
          mapLayout,
          secondaryMapViews,
          ...(normalizeString(data.primaryMapLabel)
            ? { primaryMapLabel: normalizeString(data.primaryMapLabel) }
            : {}),
        }
      : {}),
    // The primary renderer is independent of the grid, so it sits outside the
    // `mapLayout` block above: a 1x1 Cesium project has no grid to persist.
    ...(normalizePrimaryRenderer(data.primaryRenderer)
      ? { primaryRenderer: normalizePrimaryRenderer(data.primaryRenderer)! }
      : {}),
    ...(parsedOverviewMap && !isDefaultOverviewMapConfig(parsedOverviewMap)
      ? { overviewMap: parsedOverviewMap }
      : {}),
    ...(styleLibrary.length > 0 ? { styleLibrary } : {}),
    ...(parsedComments.length > 0 ? { comments: parsedComments } : {}),
    ...(parsedInteraction ? { interaction: parsedInteraction } : {}),
    metadata: data.metadata ?? {},
  };
}

function collectMapViewDiagnostics(
  rawView: Record<string, unknown>,
  normalized: MapViewState,
  basePath: string,
  warn: (code: ProjectDiagnosticCode, path: string, message: string) => void,
): void {
  if (rawView.center !== undefined) {
    if (!Array.isArray(rawView.center) || rawView.center.length !== 2) {
      warn("invalid-field-type", `${basePath}.center`, "Expected [lng, lat] center array.");
    } else {
      const [lng, lat] = rawView.center;
      if (typeof lng !== "number" || !Number.isFinite(lng)) {
        warn("invalid-field-type", `${basePath}.center[0]`, "Expected finite longitude.");
      } else if (lng !== normalized.center[0]) {
        warn(
          "value-clamped",
          `${basePath}.center[0]`,
          `Longitude ${lng} clamped to ${normalized.center[0]}.`,
        );
      }
      if (typeof lat !== "number" || !Number.isFinite(lat)) {
        warn("invalid-field-type", `${basePath}.center[1]`, "Expected finite latitude.");
      } else if (lat !== normalized.center[1]) {
        warn(
          "value-clamped",
          `${basePath}.center[1]`,
          `Latitude ${lat} clamped to ${normalized.center[1]}.`,
        );
      }
    }
  }
  if (rawView.zoom !== undefined) {
    if (typeof rawView.zoom !== "number" || !Number.isFinite(rawView.zoom)) {
      warn("invalid-field-type", `${basePath}.zoom`, "Expected finite zoom value.");
    } else if (rawView.zoom !== normalized.zoom) {
      warn(
        "value-clamped",
        `${basePath}.zoom`,
        `Zoom ${rawView.zoom} clamped to ${normalized.zoom}.`,
      );
    }
  }
  if (rawView.pitch !== undefined) {
    if (typeof rawView.pitch !== "number" || !Number.isFinite(rawView.pitch)) {
      warn("invalid-field-type", `${basePath}.pitch`, "Expected finite pitch value.");
    } else if (rawView.pitch !== normalized.pitch) {
      warn(
        "value-clamped",
        `${basePath}.pitch`,
        `Pitch ${rawView.pitch} clamped to ${normalized.pitch}.`,
      );
    }
  }
  if (rawView.bearing !== undefined) {
    if (typeof rawView.bearing !== "number" || !Number.isFinite(rawView.bearing)) {
      warn("invalid-field-type", `${basePath}.bearing`, "Expected finite bearing value.");
    } else if (rawView.bearing !== normalized.bearing) {
      warn(
        "value-normalized",
        `${basePath}.bearing`,
        `Bearing ${rawView.bearing} normalized to ${normalized.bearing}.`,
      );
    }
  }
  if (rawView.bbox !== undefined && normalized.bbox === undefined) {
    warn("field-dropped", `${basePath}.bbox`, "Dropped invalid mapView bbox.");
  }
}

const DIAGNOSTIC_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function formatPropertyPath(base: string, key: string): string {
  return DIAGNOSTIC_IDENTIFIER_RE.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

function formatDiagnosticValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isValidCommentAnchor(anchor: unknown): boolean {
  if (!anchor || typeof anchor !== "object") return false;
  const anchorObj = anchor as Record<string, unknown>;
  if (
    anchorObj.type === "point" &&
    Array.isArray(anchorObj.lngLat) &&
    anchorObj.lngLat.length === 2 &&
    typeof anchorObj.lngLat[0] === "number" &&
    typeof anchorObj.lngLat[1] === "number"
  ) {
    return true;
  }
  if (
    anchorObj.type === "feature" &&
    typeof anchorObj.layerId === "string" &&
    (typeof anchorObj.featureId === "string" || typeof anchorObj.featureId === "number")
  ) {
    return true;
  }
  return false;
}

function collectProjectDiagnostics(
  raw: Record<string, unknown>,
  project: GeoLibreProject,
  diagnostics: ProjectDiagnostic[],
): void {
  const warn = (code: ProjectDiagnosticCode, path: string, message: string) => {
    diagnostics.push({ severity: "warning", code, path, message });
  };

  // Top-level scalar checks
  if (raw.basemapVisible !== undefined && typeof raw.basemapVisible !== "boolean") {
    warn("invalid-field-type", "$.basemapVisible", "Invalid basemapVisible; defaulted to true.");
  }
  if (raw.basemapOpacity !== undefined) {
    if (typeof raw.basemapOpacity !== "number" || !Number.isFinite(raw.basemapOpacity)) {
      warn("invalid-field-type", "$.basemapOpacity", "Invalid basemapOpacity; defaulted to 1.");
    } else if (raw.basemapOpacity !== project.basemapOpacity) {
      warn(
        "value-clamped",
        "$.basemapOpacity",
        `basemapOpacity ${raw.basemapOpacity} clamped to ${project.basemapOpacity}.`,
      );
    }
  }
  if (
    raw.blankBackgroundColor !== undefined &&
    raw.blankBackgroundColor !== null &&
    project.blankBackgroundColor === null
  ) {
    warn(
      "field-dropped",
      "$.blankBackgroundColor",
      "Dropped invalid blankBackgroundColor (expected #RRGGBB hex color).",
    );
  }
  if (raw.basemapLabelLanguage !== undefined) {
    const normalizedLang = project.basemapLabelLanguage ?? DEFAULT_BASEMAP_LABEL_LANGUAGE;
    if (raw.basemapLabelLanguage !== normalizedLang) {
      warn(
        "value-normalized",
        "$.basemapLabelLanguage",
        `Normalized basemapLabelLanguage to "${normalizedLang}".`,
      );
    }
  }
  if (
    raw.primaryRenderer !== undefined &&
    raw.primaryRenderer !== DEFAULT_PRIMARY_RENDERER &&
    project.primaryRenderer === undefined
  ) {
    warn(
      "value-normalized",
      "$.primaryRenderer",
      `Unsupported primaryRenderer ${formatDiagnosticValue(raw.primaryRenderer)}; defaulted to ${DEFAULT_PRIMARY_RENDERER}.`,
    );
  }
  if (raw.dashboardColumns !== undefined) {
    if (typeof raw.dashboardColumns !== "number" || !Number.isFinite(raw.dashboardColumns)) {
      warn(
        "invalid-field-type",
        "$.dashboardColumns",
        `Invalid dashboardColumns; defaulted to ${project.dashboardColumns}.`,
      );
    } else if (raw.dashboardColumns !== project.dashboardColumns) {
      warn(
        "value-clamped",
        "$.dashboardColumns",
        `dashboardColumns ${raw.dashboardColumns} clamped to ${project.dashboardColumns}.`,
      );
    }
  }

  // Camera
  if (raw.mapView && typeof raw.mapView === "object" && !Array.isArray(raw.mapView)) {
    collectMapViewDiagnostics(
      raw.mapView as Record<string, unknown>,
      project.mapView,
      "$.mapView",
      warn,
    );
  }
  if (Array.isArray(raw.secondaryMapViews) && project.secondaryMapViews?.length) {
    const retainedSecondaryById = new Map(project.secondaryMapViews.map((v) => [v.id, v]));
    const seenSecondaryIds = new Set<string>();
    raw.secondaryMapViews.forEach((entry, index) => {
      if (!entry || typeof entry !== "object") return;
      const candidate = entry as Record<string, unknown>;
      const id = normalizeString(candidate.id).trim();
      if (!id || seenSecondaryIds.has(id)) return;
      seenSecondaryIds.add(id);
      const normalized = retainedSecondaryById.get(id);
      if (
        normalized &&
        candidate.view &&
        typeof candidate.view === "object" &&
        !Array.isArray(candidate.view)
      ) {
        collectMapViewDiagnostics(
          candidate.view as Record<string, unknown>,
          normalized.view,
          `$.secondaryMapViews[${index}].view`,
          warn,
        );
      }
    });
  }

  // Layer groups
  const normalizedGroupById = new Map((project.layerGroups ?? []).map((g) => [g.id, g]));
  if (raw.layerGroups !== undefined) {
    if (!Array.isArray(raw.layerGroups)) {
      warn("invalid-field-type", "$.layerGroups", "Expected layerGroups to be an array.");
    } else {
      const seenGroupIds = new Set<string>();
      raw.layerGroups.forEach((entry, index) => {
        const path = `$.layerGroups[${index}]`;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          warn("entry-dropped", path, "Dropped non-object layer group entry.");
          return;
        }
        const candidate = entry as Record<string, unknown>;
        const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
        if (!id || seenGroupIds.has(id)) {
          warn("entry-dropped", path, "Dropped layer group with missing or duplicate id.");
          return;
        }
        seenGroupIds.add(id);
        const normalized = normalizedGroupById.get(id);
        if (!normalized) return;
        if (candidate.opacity !== undefined) {
          if (typeof candidate.opacity !== "number" || !Number.isFinite(candidate.opacity)) {
            warn("invalid-field-type", `${path}.opacity`, "Invalid group opacity; defaulted.");
          } else if (candidate.opacity !== normalized.opacity) {
            warn(
              "value-clamped",
              `${path}.opacity`,
              `Group opacity ${candidate.opacity} clamped to ${normalized.opacity}.`,
            );
          }
        }
        if (
          typeof candidate.parentId === "string" &&
          candidate.parentId.trim() !== "" &&
          normalized.parentId === undefined
        ) {
          warn(
            "dangling-reference",
            `${path}.parentId`,
            `Cleared dangling or cyclic group parentId "${candidate.parentId.trim()}".`,
          );
        }
      });
    }
  }

  // Layers
  const validGroupIds = new Set((project.layerGroups ?? []).map((g) => g.id));
  if (raw.layers !== undefined) {
    if (!Array.isArray(raw.layers)) {
      warn("invalid-field-type", "$.layers", "Expected layers to be an array.");
    } else {
      let normalizedIndex = 0;
      raw.layers.forEach((entry, index) => {
        const path = `$.layers[${index}]`;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          warn("entry-dropped", path, "Dropped non-object layer entry.");
          return;
        }
        const rawLayer = entry as Record<string, unknown>;
        const normalized = project.layers[normalizedIndex];
        normalizedIndex += 1;
        if (!normalized) return;

        if (typeof rawLayer.type !== "string" || !KNOWN_LAYER_TYPES.has(rawLayer.type)) {
          warn(
            "unknown-layer-type",
            `${path}.type`,
            `Unrecognized layer type ${formatDiagnosticValue(rawLayer.type)}.`,
          );
        }
        if (rawLayer.opacity !== undefined) {
          if (typeof rawLayer.opacity !== "number" || !Number.isFinite(rawLayer.opacity)) {
            warn("invalid-field-type", `${path}.opacity`, "Invalid layer opacity; defaulted to 1.");
          } else if (rawLayer.opacity !== normalized.opacity) {
            warn(
              "value-clamped",
              `${path}.opacity`,
              `Layer opacity ${rawLayer.opacity} clamped to ${normalized.opacity}.`,
            );
          }
        }
        if (
          rawLayer.metadata &&
          typeof rawLayer.metadata === "object" &&
          !Array.isArray(rawLayer.metadata)
        ) {
          const rawMeta = rawLayer.metadata as Record<string, unknown>;
          if (rawMeta.localBytesUrl !== undefined) {
            warn(
              "field-dropped",
              `${path}.metadata.localBytesUrl`,
              "Stripped session-only localBytesUrl from layer metadata.",
            );
          }
          if (
            rawLayer.type === "3d-tiles" &&
            rawMeta.sourceKind === "3d-tiles-url" &&
            normalized.metadata.sourceKind === ARCGIS_I3S_SOURCE_KIND
          ) {
            warn(
              "legacy-migrated",
              path,
              "Migrated legacy 3D Tiles SceneServer layer to ArcGIS I3S scene layer.",
            );
          }
        }
        if (rawLayer.geoarrow !== undefined) {
          warn("field-dropped", `${path}.geoarrow`, "Stripped runtime geoarrow cache from layer.");
        }
        if (rawLayer.datasetId !== undefined) {
          warn("field-dropped", `${path}.datasetId`, "Stripped runtime datasetId from layer.");
        }
        if (rawLayer.filterExpression !== undefined && normalized.filterExpression === undefined) {
          warn(
            "field-dropped",
            `${path}.filterExpression`,
            "Dropped invalid MapLibre filterExpression.",
          );
        }
        if (rawLayer.capabilities !== undefined && normalized.capabilities === undefined) {
          warn("field-dropped", `${path}.capabilities`, "Dropped empty or invalid capabilities.");
        }
        if (rawLayer.savedView !== undefined && normalized.savedView === undefined) {
          warn(
            "field-dropped",
            `${path}.savedView`,
            "Dropped unsupported or invalid savedView metadata.",
          );
        }
        if (
          rawLayer.descriptiveMetadata !== undefined &&
          normalized.descriptiveMetadata === undefined
        ) {
          warn(
            "field-dropped",
            `${path}.descriptiveMetadata`,
            "Dropped empty or invalid descriptiveMetadata.",
          );
        }
        if (rawLayer.derivation !== undefined && normalized.derivation === undefined) {
          warn("field-dropped", `${path}.derivation`, "Dropped invalid layer derivation.");
        }
        if (
          typeof rawLayer.groupId === "string" &&
          rawLayer.groupId &&
          !validGroupIds.has(rawLayer.groupId)
        ) {
          warn(
            "dangling-reference",
            `${path}.groupId`,
            `Cleared dangling layer groupId "${rawLayer.groupId}".`,
          );
        }
      });
    }
  }

  // selectedLayerId
  if (raw.selectedLayerId !== undefined && raw.selectedLayerId !== null) {
    if (typeof raw.selectedLayerId !== "string") {
      warn("invalid-field-type", "$.selectedLayerId", "Dropped non-string selectedLayerId.");
    } else if (project.selectedLayerId === undefined) {
      warn(
        "dangling-reference",
        "$.selectedLayerId",
        `Cleared dangling selectedLayerId "${raw.selectedLayerId}".`,
      );
    }
  }

  // Preferences
  if (raw.preferences && typeof raw.preferences === "object" && !Array.isArray(raw.preferences)) {
    const rawPrefs = raw.preferences as Record<string, unknown>;
    if (rawPrefs.map && typeof rawPrefs.map === "object" && !Array.isArray(rawPrefs.map)) {
      const rawMap = rawPrefs.map as Record<string, unknown>;
      if (rawMap.bounds !== undefined) {
        if (
          !Array.isArray(rawMap.bounds) ||
          rawMap.bounds.length !== 4 ||
          !rawMap.bounds.every((v) => typeof v === "number" && Number.isFinite(v))
        ) {
          warn("invalid-field-type", "$.preferences.map.bounds", "Invalid map bounds; defaulted.");
        } else {
          const [w, s, e, n] = rawMap.bounds as number[];
          const [nw, ns, ne, nn] = project.preferences.map.bounds;
          if (w !== nw || s !== ns || e !== ne || n !== nn) {
            warn(
              "value-clamped",
              "$.preferences.map.bounds",
              "Map bounds were clamped or reset to valid geographic limits.",
            );
          }
        }
      }
      for (const numField of ["minZoom", "maxZoom", "maxPitch"] as const) {
        if (
          rawMap[numField] !== undefined &&
          (typeof rawMap[numField] !== "number" || !Number.isFinite(rawMap[numField]))
        ) {
          warn(
            "invalid-field-type",
            `$.preferences.map.${numField}`,
            `Invalid ${numField}; defaulted.`,
          );
        }
      }
      if (
        rawMap.scaleUnit !== undefined &&
        rawMap.scaleUnit !== "metric" &&
        rawMap.scaleUnit !== "imperial" &&
        rawMap.scaleUnit !== "nautical"
      ) {
        warn(
          "value-normalized",
          "$.preferences.map.scaleUnit",
          `Unsupported scaleUnit ${formatDiagnosticValue(rawMap.scaleUnit)}; defaulted to metric.`,
        );
      }
      if (
        rawMap.terrainExaggeration !== undefined &&
        project.preferences.map.terrainExaggeration === undefined
      ) {
        warn(
          "field-dropped",
          "$.preferences.map.terrainExaggeration",
          "Dropped invalid terrainExaggeration.",
        );
      }
      if (
        rawMap.terrainSource !== undefined &&
        project.preferences.map.terrainSource === undefined
      ) {
        warn(
          "field-dropped",
          "$.preferences.map.terrainSource",
          "Dropped unsupported terrainSource (expected HTTP(S) URL).",
        );
      }
    }
    if (Array.isArray(rawPrefs.environmentVariables)) {
      rawPrefs.environmentVariables.forEach((entry, index) => {
        if (!normalizeEnvironmentVariable(entry)) {
          warn(
            "entry-dropped",
            `$.preferences.environmentVariables[${index}]`,
            "Dropped invalid environment variable entry.",
          );
        }
      });
    }
  }

  // Plugins
  if (raw.plugins && typeof raw.plugins === "object" && !Array.isArray(raw.plugins)) {
    const rawPlugins = raw.plugins as Record<string, unknown>;
    if (Array.isArray(rawPlugins.manifestUrls)) {
      rawPlugins.manifestUrls.forEach((url, index) => {
        if (typeof url !== "string" || !isAllowedPluginManifestUrl(url.trim())) {
          warn(
            "entry-dropped",
            `$.plugins.manifestUrls[${index}]`,
            "Dropped disallowed or invalid plugin manifest URL.",
          );
        }
      });
    }
    if (
      rawPlugins.mapControlPositions &&
      typeof rawPlugins.mapControlPositions === "object" &&
      !Array.isArray(rawPlugins.mapControlPositions)
    ) {
      for (const [pluginId, pos] of Object.entries(
        rawPlugins.mapControlPositions as Record<string, unknown>,
      )) {
        if (!PROJECT_PLUGIN_CONTROL_POSITIONS.has(pos as ProjectPluginControlPosition)) {
          warn(
            "field-dropped",
            formatPropertyPath("$.plugins.mapControlPositions", pluginId),
            `Dropped invalid plugin control position ${formatDiagnosticValue(pos)}.`,
          );
        }
      }
    }
  }

  // Processing history (legacy H3 tool migration + dropped runs)
  if (Array.isArray(raw.processingHistory)) {
    const maxScan = MAX_PROCESSING_HISTORY * 10;
    const startOffset =
      raw.processingHistory.length > maxScan ? raw.processingHistory.length - maxScan : 0;
    if (startOffset > 0) {
      warn(
        "entry-dropped",
        "$.processingHistory",
        `Truncated ${startOffset} oldest processingHistory entries beyond the ${MAX_PROCESSING_HISTORY}-run limit.`,
      );
    }
    const seenRunIds = new Set<string>();
    const validEntries: Array<{ index: number; toolId: string }> = [];
    for (let index = startOffset; index < raw.processingHistory.length; index += 1) {
      const entry = raw.processingHistory[index];
      const path = `$.processingHistory[${index}]`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        warn("entry-dropped", path, "Dropped non-object processingHistory entry.");
        continue;
      }
      const candidate = entry as Record<string, unknown>;
      const id = normalizeString(candidate.id).trim();
      const toolId = normalizeString(candidate.toolId).trim();
      const kind = candidate.kind as ProcessingRunKind | undefined;
      if (!id || !toolId || seenRunIds.has(id) || !kind || !PROCESSING_RUN_KINDS.has(kind)) {
        warn("entry-dropped", path, "Dropped invalid or duplicate processingHistory entry.");
        continue;
      }
      seenRunIds.add(id);
      validEntries.push({ index, toolId });
    }
    const retainedStart = Math.max(0, validEntries.length - MAX_PROCESSING_HISTORY);
    for (let i = 0; i < retainedStart; i += 1) {
      warn(
        "entry-dropped",
        `$.processingHistory[${validEntries[i].index}]`,
        `Dropped processingHistory entry exceeding the ${MAX_PROCESSING_HISTORY}-run limit.`,
      );
    }
    for (let i = retainedStart; i < validEntries.length; i += 1) {
      const { index, toolId } = validEntries[i];
      const migrated = Object.hasOwn(LEGACY_H3_PROCESSING_TOOL_IDS, toolId)
        ? LEGACY_H3_PROCESSING_TOOL_IDS[toolId]
        : undefined;
      if (migrated) {
        warn(
          "legacy-migrated",
          `$.processingHistory[${index}].toolId`,
          `Migrated legacy processing toolId "${toolId}" to "${migrated}".`,
        );
      }
    }
  }

  // Widgets, bookmarks, bookmarkGroups, comments, models, storymap chapters
  if (Array.isArray(raw.widgets)) {
    const seen = new Set<string>();
    raw.widgets.forEach((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        warn("entry-dropped", `$.widgets[${index}]`, "Dropped invalid or duplicate widget.");
        return;
      }
      const candidate = entry as Record<string, unknown>;
      const id = normalizeString(candidate.id).trim();
      const layerId = normalizeString(candidate.layerId).trim();
      const type = candidate.type;
      if (
        !id ||
        !layerId ||
        seen.has(id) ||
        typeof type !== "string" ||
        !DASHBOARD_WIDGET_TYPES.includes(type as DashboardWidgetType)
      ) {
        warn("entry-dropped", `$.widgets[${index}]`, "Dropped invalid or duplicate widget.");
      } else {
        seen.add(id);
      }
    });
  }
  if (Array.isArray(raw.bookmarkGroups)) {
    const seen = new Set<string>();
    raw.bookmarkGroups.forEach((entry, index) => {
      const id =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? typeof (entry as Record<string, unknown>).id === "string"
            ? ((entry as Record<string, unknown>).id as string).trim()
            : ""
          : "";
      if (!id || !SAFE_BOOKMARK_ID_RE.test(id) || seen.has(id)) {
        warn(
          "entry-dropped",
          `$.bookmarkGroups[${index}]`,
          "Dropped invalid or duplicate bookmark group.",
        );
      } else {
        seen.add(id);
      }
    });
  }
  if (Array.isArray(raw.bookmarks)) {
    const seen = new Set<string>();
    let keptCount = 0;
    const finite = (value: unknown): number | null =>
      typeof value === "number" && Number.isFinite(value) ? value : null;
    raw.bookmarks.forEach((entry, index) => {
      if (
        keptCount >= MAX_PROJECT_BOOKMARKS ||
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry)
      ) {
        warn("entry-dropped", `$.bookmarks[${index}]`, "Dropped invalid or duplicate bookmark.");
        return;
      }
      const candidate = entry as Record<string, unknown>;
      const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
      const lng = finite(candidate.lng);
      const lat = finite(candidate.lat);
      const zoom = finite(candidate.zoom);
      if (
        !id ||
        !SAFE_BOOKMARK_ID_RE.test(id) ||
        seen.has(id) ||
        lng === null ||
        lat === null ||
        zoom === null ||
        lng < -180 ||
        lng > 180 ||
        lat < -90 ||
        lat > 90 ||
        zoom < 0 ||
        zoom > 24
      ) {
        warn("entry-dropped", `$.bookmarks[${index}]`, "Dropped invalid or duplicate bookmark.");
      } else {
        seen.add(id);
        keptCount += 1;
      }
    });
  }
  if (Array.isArray(raw.comments)) {
    raw.comments.forEach((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        warn("entry-dropped", `$.comments[${index}]`, "Dropped invalid project comment.");
        return;
      }
      const candidate = entry as Record<string, unknown>;
      if (
        typeof candidate.id !== "string" ||
        !candidate.id ||
        !isValidCommentAnchor(candidate.anchor)
      ) {
        warn("entry-dropped", `$.comments[${index}]`, "Dropped invalid project comment.");
      }
    });
  }
  if (Array.isArray(raw.models)) {
    const seen = new Set<string>();
    raw.models.forEach((entry, index) => {
      const id =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? normalizeString((entry as Record<string, unknown>).id).trim()
          : "";
      if (!id || seen.has(id)) {
        warn("entry-dropped", `$.models[${index}]`, "Dropped invalid or duplicate model.");
      } else {
        seen.add(id);
      }
    });
  }
  if (raw.storymap && typeof raw.storymap === "object" && !Array.isArray(raw.storymap)) {
    const rawChapters = (raw.storymap as Record<string, unknown>).chapters;
    if (Array.isArray(rawChapters)) {
      const seen = new Set<string>();
      rawChapters.forEach((entry, index) => {
        const normalized = normalizeStoryChapter(entry);
        if (!normalized || seen.has(normalized.id)) {
          warn(
            "entry-dropped",
            `$.storymap.chapters[${index}]`,
            "Dropped invalid or duplicate storymap chapter.",
          );
        } else {
          seen.add(normalized.id);
        }
      });
    }
  }
}

/**
 * Parse a `.geolibre.json` string or already-decoded object and return both the
 * normalized {@link GeoLibreProject} and structured diagnostics (non-fatal
 * warnings for clamped, normalized, migrated, or dropped fields, plus fatal
 * parse/schema errors with JSON paths and codes).
 */
export function parseProjectWithDiagnostics(input: unknown): ParseProjectResult {
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      const diagnostic: ProjectDiagnostic = {
        severity: "error",
        code: "invalid-json",
        path: "$",
        message: error instanceof Error ? error.message : "Invalid JSON",
      };
      return {
        ok: false,
        project: null,
        diagnostics: [diagnostic],
        warnings: [],
        errors: [diagnostic],
      };
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const diagnostic: ProjectDiagnostic = {
      severity: "error",
      code: "invalid-root",
      path: "$",
      message: "Invalid GeoLibre project: expected a JSON object",
    };
    return {
      ok: false,
      project: null,
      diagnostics: [diagnostic],
      warnings: [],
      errors: [diagnostic],
    };
  }

  const data = parsed as Partial<GeoLibreProject>;
  const errors: ProjectDiagnostic[] = [];
  if (typeof data.version !== "string" || !data.version) {
    errors.push({
      severity: "error",
      code: "missing-required-field",
      path: "$.version",
      message: 'Missing or invalid required string field "version".',
    });
  }
  if (typeof data.name !== "string" || !data.name) {
    errors.push({
      severity: "error",
      code: "missing-required-field",
      path: "$.name",
      message: 'Missing or invalid required string field "name".',
    });
  }
  if (!data.mapView || typeof data.mapView !== "object" || Array.isArray(data.mapView)) {
    errors.push({
      severity: "error",
      code: "missing-required-field",
      path: "$.mapView",
      message: 'Missing or invalid required object field "mapView".',
    });
  }
  if (errors.length > 0) {
    return {
      ok: false,
      project: null,
      diagnostics: errors,
      warnings: [],
      errors,
    };
  }

  const project = buildParsedProject(data);
  const diagnostics: ProjectDiagnostic[] = [];
  collectProjectDiagnostics(parsed as Record<string, unknown>, project, diagnostics);
  return {
    ok: true,
    project,
    diagnostics,
    warnings: diagnostics,
    errors: [],
  };
}

export function parseProject(json: string): GeoLibreProject {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid GeoLibre project: expected a JSON object");
  }
  const data = parsed as Partial<GeoLibreProject>;
  if (
    typeof data.version !== "string" ||
    !data.version ||
    typeof data.name !== "string" ||
    !data.name ||
    !data.mapView ||
    typeof data.mapView !== "object" ||
    Array.isArray(data.mapView)
  ) {
    throw new Error("Invalid GeoLibre project: missing required fields");
  }
  return buildParsedProject(data);
}

/**
 * Coerce an untrusted (possibly hand-edited) `layerGroups` array into valid
 * {@link LayerGroup} records, dropping entries without a usable id and
 * de-duplicating by id. Always returns an array (empty when absent).
 *
 * @param value Raw `layerGroups` value from the project JSON.
 * @returns Normalized, de-duplicated group definitions.
 */
function normalizeLayerGroups(value: unknown): LayerGroup[] {
  if (!Array.isArray(value)) return [];
  const groups: LayerGroup[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<LayerGroup>;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const opacity =
      typeof candidate.opacity === "number" && Number.isFinite(candidate.opacity)
        ? Math.min(Math.max(candidate.opacity, 0), 1)
        : DEFAULT_LAYER_GROUP_OPACITY;
    groups.push({
      id,
      name: typeof candidate.name === "string" ? candidate.name : id,
      ...(typeof candidate.parentId === "string" && candidate.parentId.trim()
        ? { parentId: candidate.parentId.trim() }
        : {}),
      collapsed: candidate.collapsed === true,
      visible: candidate.visible !== false,
      opacity,
    });
  }
  const ids = new Set(groups.map((group) => group.id));
  const byId = new Map(groups.map((group) => [group.id, group]));
  return groups.map((group) => {
    if (!group.parentId || !ids.has(group.parentId) || group.parentId === group.id) {
      return group.parentId ? { ...group, parentId: undefined } : group;
    }
    let id: string | undefined = group.parentId;
    const seen = new Set([group.id]);
    while (id) {
      if (seen.has(id)) return { ...group, parentId: undefined };
      seen.add(id);
      id = byId.get(id)?.parentId;
    }
    return group;
  });
}

/**
 * Coerce an untrusted (possibly hand-edited) legend config into a valid
 * {@link LegendConfig}, dropping malformed entries. Returns undefined when no
 * usable config is present so the default is applied downstream.
 */
export function normalizeLegendConfig(legend: unknown): LegendConfig | undefined {
  if (!legend || typeof legend !== "object") return undefined;
  const candidate = legend as Partial<LegendConfig>;

  const order = Array.isArray(candidate.order) ? uniqueStrings(candidate.order) : [];

  const overrides: Record<string, LegendItemOverride> = {};
  if (candidate.overrides && typeof candidate.overrides === "object") {
    for (const [key, value] of Object.entries(candidate.overrides)) {
      if (!key.trim() || !value || typeof value !== "object") continue;
      const override = value as Partial<LegendItemOverride>;
      const normalized: LegendItemOverride = {};
      // Mirror setLegendItemLabel / renderedLabel: a blank or whitespace-only
      // label is treated as "no override", so don't persist it.
      if (typeof override.label === "string" && override.label.trim() !== "") {
        normalized.label = override.label;
      }
      // Only the truthy hidden flag is meaningful; `hidden: false` is the
      // default, so dropping it keeps round-tripped projects from accumulating
      // no-op overrides (matches what the UI mutations store).
      if (override.hidden === true) normalized.hidden = true;
      if (normalized.label !== undefined || normalized.hidden !== undefined) {
        const trimmedKey = key.trim();
        if (isSafeRecordKey(trimmedKey)) overrides[trimmedKey] = normalized;
      }
    }
  }

  // Hand-authored entries: keep only well-formed items (string label + color);
  // an entry whose items all fail validation is dropped entirely so the panel
  // never renders an empty custom section from a hand-edited file.
  const customEntries: Record<string, LegendCustomEntry> = {};
  if (
    candidate.customEntries &&
    typeof candidate.customEntries === "object" &&
    !Array.isArray(candidate.customEntries)
  ) {
    for (const [key, value] of Object.entries(candidate.customEntries)) {
      if (!key.trim() || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Partial<LegendCustomEntry>;
      if (!Array.isArray(entry.items)) continue;
      const items: LegendCustomItem[] = [];
      for (const item of entry.items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const row = item as Partial<LegendCustomItem>;
        if (typeof row.label !== "string" || typeof row.color !== "string") continue;
        const shape =
          row.shape === "circle" || row.shape === "line" || row.shape === "square"
            ? row.shape
            : undefined;
        // Proportional symbol size in map pixels; bounded so a hand-edited file
        // cannot ask the panel for an absurd swatch.
        const size =
          typeof row.size === "number" && Number.isFinite(row.size) && row.size > 0
            ? Math.min(row.size, 1000)
            : undefined;
        items.push({
          label: row.label,
          color: row.color,
          ...(shape ? { shape } : {}),
          ...(size !== undefined ? { size } : {}),
        });
      }
      if (items.length === 0) continue;
      const trimmedKey = key.trim();
      if (!isSafeRecordKey(trimmedKey)) continue;
      customEntries[trimmedKey] = {
        ...(typeof entry.title === "string" && entry.title.trim() !== ""
          ? { title: entry.title }
          : {}),
        items,
      };
    }
  }

  const panelPosition =
    candidate.panelPosition === "top-left" ||
    candidate.panelPosition === "top-right" ||
    candidate.panelPosition === "bottom-left" ||
    candidate.panelPosition === "bottom-right"
      ? candidate.panelPosition
      : undefined;

  // Hand-resized panel dimensions: keep only sane finite values so a
  // hand-edited file can't collapse the panel or blow it past any viewport.
  const panelSize = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 120 && value <= 4000
      ? Math.round(value)
      : undefined;
  const panelWidth = panelSize(candidate.panelWidth);
  const panelHeight = panelSize(candidate.panelHeight);

  return {
    title: typeof candidate.title === "string" ? candidate.title : DEFAULT_LEGEND_CONFIG.title,
    groupByLayer: normalizeBoolean(candidate.groupByLayer, DEFAULT_LEGEND_CONFIG.groupByLayer),
    order,
    overrides,
    ...(Object.keys(customEntries).length > 0 ? { customEntries } : {}),
    ...(candidate.panelVisible === true ? { panelVisible: true } : {}),
    ...(candidate.panelCollapsed === true ? { panelCollapsed: true } : {}),
    ...(panelPosition ? { panelPosition } : {}),
    ...(panelWidth !== undefined ? { panelWidth } : {}),
    ...(panelHeight !== undefined ? { panelHeight } : {}),
  };
}

/**
 * Validate and coerce a story map loaded from an untrusted project file.
 *
 * Returns null when the value carries no chapters so empty story maps stay out
 * of the saved project, mirroring how plugins are only persisted when present.
 *
 * @param storymap Raw value read from the project JSON.
 * @returns A normalized story map, or null when there is nothing to keep.
 */
export function normalizeStoryMap(storymap: unknown): StoryMap | null {
  if (!storymap || typeof storymap !== "object") return null;

  const candidate = storymap as Partial<StoryMap>;
  // Drop duplicate chapter ids so updates/removals stay unambiguous and keyed
  // rendering stays stable.
  const seenChapterIds = new Set<string>();
  const chapters = Array.isArray(candidate.chapters)
    ? candidate.chapters.map(normalizeStoryChapter).filter((chapter): chapter is StoryChapter => {
        if (!chapter || seenChapterIds.has(chapter.id)) return false;
        seenChapterIds.add(chapter.id);
        return true;
      })
    : [];

  const normalized: StoryMap = {
    title: normalizeString(candidate.title),
    subtitle: normalizeString(candidate.subtitle),
    byline: normalizeString(candidate.byline),
    footer: normalizeString(candidate.footer),
    theme: candidate.theme === "light" ? "light" : "dark",
    showMarkers: normalizeBoolean(candidate.showMarkers, false),
    markerColor: normalizeString(candidate.markerColor) || DEFAULT_STORY_MAP.markerColor,
    inset: normalizeBoolean(candidate.inset, false),
    insetPosition: STORY_INSET_POSITIONS.has(candidate.insetPosition as StoryInsetPosition)
      ? (candidate.insetPosition as StoryInsetPosition)
      : DEFAULT_STORY_MAP.insetPosition,
    hideChapterNav: normalizeBoolean(candidate.hideChapterNav, false),
    startSlide: STORY_SLIDE_MODES.has(candidate.startSlide as StorySlideMode)
      ? (candidate.startSlide as StorySlideMode)
      : DEFAULT_STORY_MAP.startSlide,
    endSlide: STORY_SLIDE_MODES.has(candidate.endSlide as StorySlideMode)
      ? (candidate.endSlide as StorySlideMode)
      : DEFAULT_STORY_MAP.endSlide,
    chapters,
  };

  // Keep the story if it has chapters or any author-entered settings; only a
  // wholly-default, chapter-less story is dropped (so blank stories stay out of
  // saved projects without discarding settings entered before the first chapter).
  return storyMapHasContent(normalized) ? normalized : null;
}

/** Whether a story map carries chapters or any non-default setting. */
export function storyMapHasContent(story: StoryMap): boolean {
  if (story.chapters.length > 0) return true;
  return (
    story.title.trim() !== "" ||
    story.subtitle.trim() !== "" ||
    story.byline.trim() !== "" ||
    story.footer.trim() !== "" ||
    story.theme !== DEFAULT_STORY_MAP.theme ||
    story.showMarkers !== DEFAULT_STORY_MAP.showMarkers ||
    story.markerColor !== DEFAULT_STORY_MAP.markerColor ||
    story.inset !== DEFAULT_STORY_MAP.inset ||
    story.insetPosition !== DEFAULT_STORY_MAP.insetPosition ||
    story.hideChapterNav !== DEFAULT_STORY_MAP.hideChapterNav ||
    story.startSlide !== DEFAULT_STORY_MAP.startSlide ||
    story.endSlide !== DEFAULT_STORY_MAP.endSlide
  );
}

const STORY_ALIGNMENTS = new Set<StoryChapterAlignment>(["left", "center", "right", "full"]);

const STORY_ANIMATIONS = new Set<StoryChapterAnimation>(["flyTo", "easeTo", "jumpTo"]);

const STORY_INSET_POSITIONS = new Set<StoryInsetPosition>([
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
]);

const STORY_SLIDE_MODES = new Set<StorySlideMode>(["none", "blank", "black", "global", "adjacent"]);

function normalizeStoryChapter(chapter: unknown): StoryChapter | null {
  if (!chapter || typeof chapter !== "object") return null;

  const candidate = chapter as Partial<StoryChapter>;
  const id = normalizeString(candidate.id);
  if (!id) return null;

  const location = candidate.location;
  const center = location?.center;
  if (
    !Array.isArray(center) ||
    center.length !== 2 ||
    !center.every((value) => Number.isFinite(value))
  ) {
    return null;
  }

  return {
    id,
    title: normalizeString(candidate.title),
    description: normalizeString(candidate.description),
    image: normalizeString(candidate.image) || undefined,
    alignment: STORY_ALIGNMENTS.has(candidate.alignment as StoryChapterAlignment)
      ? (candidate.alignment as StoryChapterAlignment)
      : "left",
    hidden: normalizeBoolean(candidate.hidden, false),
    location: {
      // Clamp to valid lng/lat so a hand-edited file can't make flyTo throw.
      center: [
        clampCoordinate(Number(center[0]), -180, 180),
        clampCoordinate(Number(center[1]), -90, 90),
      ],
      // Clamp to MapLibre's valid ranges so a stored value matches the camera
      // that actually lands (bearing wraps to 0-360).
      zoom: clamp(normalizeNumber(location?.zoom, 2), 0, 24),
      pitch: clamp(normalizeNumber(location?.pitch, 0), 0, 85),
      bearing: ((normalizeNumber(location?.bearing, 0) % 360) + 360) % 360,
    },
    mapAnimation: STORY_ANIMATIONS.has(candidate.mapAnimation as StoryChapterAnimation)
      ? (candidate.mapAnimation as StoryChapterAnimation)
      : "flyTo",
    rotateAnimation: normalizeBoolean(candidate.rotateAnimation, false),
    // Leave old files unchanged; absent/invalid timings use the playback default.
    ...(typeof candidate.durationSeconds === "number" && Number.isFinite(candidate.durationSeconds)
      ? { durationSeconds: normalizeStoryChapterDurationSeconds(candidate.durationSeconds) }
      : {}),
    onChapterEnter: normalizeOpacityChanges(candidate.onChapterEnter),
    onChapterExit: normalizeOpacityChanges(candidate.onChapterExit),
  };
}

function normalizeOpacityChanges(value: unknown): StoryLayerOpacityChange[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry): StoryLayerOpacityChange | null => {
      if (!entry || typeof entry !== "object") return null;
      const candidate = entry as Partial<StoryLayerOpacityChange>;
      const layerId = normalizeString(candidate.layerId);
      if (!layerId) return null;
      const id = normalizeString(candidate.id);
      return {
        ...(id ? { id } : {}),
        layerId,
        opacity: clamp(normalizeNumber(candidate.opacity, 1), 0, 1),
        ...(Number.isFinite(candidate.duration)
          ? { duration: Math.max(0, Number(candidate.duration)) }
          : {}),
      };
    })
    .filter((entry): entry is StoryLayerOpacityChange => Boolean(entry));
}

function normalizeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Coerce an untrusted (possibly hand-edited) `models` array into valid
 * {@link ProcessingModel} records. Drops models and steps without a usable id or
 * tool id, de-duplicates models by id, and keeps step `parameters` as a plain
 * object (the runner validates parameter values per tool at run time). Returns
 * `null` when there is nothing worth persisting, so a model-less project stays
 * free of the key.
 *
 * @param value Raw `models` value from the project JSON.
 * @returns Normalized models, or `null` when none survive.
 */
export function normalizeModels(value: unknown): ProcessingModel[] | null {
  if (!Array.isArray(value)) return null;
  const models: ProcessingModel[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<ProcessingModel>;
    const id = normalizeString(candidate.id).trim();
    if (!id || seen.has(id)) continue;
    const steps: ProcessingModelStep[] = [];
    const rawSteps = Array.isArray(candidate.steps) ? candidate.steps : [];
    const seenStepIds = new Set<string>();
    for (const rawStep of rawSteps) {
      if (!rawStep || typeof rawStep !== "object") continue;
      const step = rawStep as Partial<ProcessingModelStep>;
      const stepId = normalizeString(step.id).trim();
      const toolId = normalizeString(step.toolId).trim();
      if (!stepId || !toolId || seenStepIds.has(stepId)) continue;
      seenStepIds.add(stepId);
      const inputParam = normalizeString(step.inputParam).trim();
      steps.push({
        id: stepId,
        toolId,
        parameters:
          step.parameters && typeof step.parameters === "object"
            ? (step.parameters as Record<string, unknown>)
            : {},
        ...(inputParam ? { inputParam } : {}),
      });
    }
    seen.add(id);
    const graph = normalizeModelGraph((candidate as { graph?: unknown }).graph);
    models.push({
      id,
      name: normalizeString(candidate.name),
      steps,
      ...(graph ? { graph } : {}),
    });
  }
  return models.length > 0 ? models : null;
}

const MODEL_NODE_KINDS = new Set<ModelGraphNodeKind>([
  "input",
  "tool",
  "output",
  "iterate-features",
  "iterate-rasters",
  "collect-results",
  "conditional-switch",
  "conditional-merge",
]);
const MODEL_TOOL_PROVIDERS = new Set<ModelToolProvider>(["vector", "whitebox"]);

/** Deepest loop-body nesting a loaded model keeps; anything deeper is dropped. */
const MAX_MODEL_BODY_DEPTH = 16;

/** Coerce an untrusted number to a finite canvas coordinate. */
function normalizeCoordinate(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Coerce an untrusted `graph` value into a {@link ProcessingModelGraph}. Drops
 * nodes without a usable id or an unknown kind, de-duplicates node ids, and
 * drops edges that do not connect two surviving nodes or that name an empty
 * port. Self-edges are dropped too, since a node cannot feed itself.
 *
 * Structural validity beyond this (cycles, type mismatches, missing required
 * inputs) is the runner's job — those depend on the tool registries, which the
 * project layer deliberately does not import.
 *
 * @param value Raw `graph` value from the project JSON.
 * @param depth How many loop bodies deep this graph sits (internal).
 * @returns The normalized graph, or `null` when it has no usable nodes.
 */
export function normalizeModelGraph(value: unknown, depth = 0): ProcessingModelGraph | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<ProcessingModelGraph>;
  const nodes: ModelGraphNode[] = [];
  const nodeIds = new Set<string>();
  for (const entry of Array.isArray(raw.nodes) ? raw.nodes : []) {
    if (!entry || typeof entry !== "object") continue;
    const node = entry as Partial<ModelGraphNode>;
    const nodeId = normalizeString(node.id).trim();
    const kind = node.kind as ModelGraphNodeKind;
    if (!nodeId || nodeIds.has(nodeId) || !MODEL_NODE_KINDS.has(kind)) continue;
    nodeIds.add(nodeId);
    const layerId = normalizeString(node.layerId).trim();
    const toolId = normalizeString(node.toolId).trim();
    const name = normalizeString(node.name).trim();
    const provider = node.provider as ModelToolProvider;
    // Loop bodies nest; cap the depth so a crafted project cannot overflow the
    // stack here or in runModelGraph, which recurses the same way.
    const body =
      node.body && depth < MAX_MODEL_BODY_DEPTH ? normalizeModelGraph(node.body, depth + 1) : null;
    nodes.push({
      id: nodeId,
      kind,
      x: normalizeCoordinate(node.x),
      y: normalizeCoordinate(node.y),
      ...(layerId ? { layerId } : {}),
      ...(toolId ? { toolId } : {}),
      ...(MODEL_TOOL_PROVIDERS.has(provider) ? { provider } : {}),
      ...(node.parameters && typeof node.parameters === "object" && !Array.isArray(node.parameters)
        ? { parameters: node.parameters as Record<string, unknown> }
        : {}),
      ...(name ? { name } : {}),
      ...(body ? { body } : {}),
    });
  }
  if (nodes.length === 0) return null;

  const edges: ModelGraphEdge[] = [];
  const edgeIds = new Set<string>();
  for (const entry of Array.isArray(raw.edges) ? raw.edges : []) {
    if (!entry || typeof entry !== "object") continue;
    const edge = entry as Partial<ModelGraphEdge>;
    const edgeId = normalizeString(edge.id).trim();
    const from = normalizeString(edge.from).trim();
    const to = normalizeString(edge.to).trim();
    const fromPort = normalizeString(edge.fromPort).trim();
    const toPort = normalizeString(edge.toPort).trim();
    if (!edgeId || edgeIds.has(edgeId)) continue;
    if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) continue;
    if (!fromPort || !toPort) continue;
    edgeIds.add(edgeId);
    edges.push({ id: edgeId, from, fromPort, to, toPort });
  }
  return { nodes, edges };
}

const PROCESSING_RUN_KINDS = new Set<ProcessingRunKind>([
  "vector",
  "statistics",
  "network",
  "whitebox",
  "raster",
  "conversion",
  "algorithm",
  "provider",
]);

/**
 * Old H3 vector-tool IDs from projects saved before the DGGS rename.
 * Mapped onto current tool ids during project load.
 */
const LEGACY_H3_PROCESSING_TOOL_IDS: Readonly<Record<string, string>> = {
  "h3-grid": "dggs-grid",
  "h3-bin-points": "dggs-bin",
};

/**
 * Coerce an untrusted (possibly hand-edited) `processingHistory` array into
 * valid {@link ProcessingRun} records. Drops entries without a usable id, tool
 * id, or known kind, de-duplicates by id, keeps `parameters` as a plain object,
 * and caps the list at {@link MAX_PROCESSING_HISTORY} (keeping the newest,
 * i.e. last, entries). Returns `null` when nothing survives, so a history-less
 * project stays free of the key.
 *
 * @param value Raw `processingHistory` value from the project JSON.
 * @returns Normalized runs, or `null` when none survive.
 */
/**
 * Accept the Object-Based Analysis workbench blob (`obia`) only as a plain,
 * JSON-serializable object carrying a numeric `version`. Its fields are owned
 * and validated by the desktop app, which treats anything it does not
 * recognise as absent; core only guarantees the shape survives a round trip.
 *
 * @param value Raw `obia` value from the project JSON.
 * @returns A detached copy, or `null` when absent or malformed.
 */
export function normalizeObiaWorkbench(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof (value as { version?: unknown }).version !== "number") return null;
  try {
    const copy: unknown = JSON.parse(JSON.stringify(value));
    return copy && typeof copy === "object" ? (copy as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Provenance fields a provider run may carry (`provider`, `engineVersion`,
 * `inputHashes`, `outputLayerIds`, `actor`). All optional and additive, so a
 * project written by an older build normalizes to the same record as before.
 */
function normalizeProcessingRunProvenance(
  candidate: Partial<ProcessingRun>,
): Pick<ProcessingRun, "provider" | "engineVersion" | "inputHashes" | "outputLayerIds" | "actor"> {
  const out: Pick<
    ProcessingRun,
    "provider" | "engineVersion" | "inputHashes" | "outputLayerIds" | "actor"
  > = {};
  const provider = normalizeString(candidate.provider).trim();
  if (provider) out.provider = provider;
  const engineVersion = normalizeString(candidate.engineVersion).trim();
  if (engineVersion) out.engineVersion = engineVersion;
  const actor = normalizeString(candidate.actor).trim();
  if (actor) out.actor = actor;
  if (candidate.inputHashes && typeof candidate.inputHashes === "object") {
    const hashes = Object.fromEntries(
      Object.entries(candidate.inputHashes)
        .filter(([, hash]) => typeof hash === "string" && /^[0-9a-f]{64}$/i.test(hash))
        .map(([key, hash]) => [key, (hash as string).toLowerCase()]),
    ) as Record<string, string>;
    if (Object.keys(hashes).length > 0) out.inputHashes = hashes;
  }
  if (Array.isArray(candidate.outputLayerIds)) {
    const ids = candidate.outputLayerIds.filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
    if (ids.length > 0) out.outputLayerIds = ids;
  }
  return out;
}

export function normalizeProcessingHistory(value: unknown): ProcessingRun[] | null {
  if (!Array.isArray(value)) return null;
  // Bound the work for a crafted or corrupted file (shared/collaboration
  // projects reach this path too): only the newest entries can survive the
  // cap anyway, so ignore all but a generous tail up front.
  const source =
    value.length > MAX_PROCESSING_HISTORY * 10 ? value.slice(-MAX_PROCESSING_HISTORY * 10) : value;
  const runs: ProcessingRun[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<ProcessingRun>;
    const id = normalizeString(candidate.id).trim();
    let toolId = normalizeString(candidate.toolId).trim();
    const kind = candidate.kind;
    if (!id || !toolId || seen.has(id)) continue;
    if (!kind || !PROCESSING_RUN_KINDS.has(kind)) continue;
    seen.add(id);
    const inputLayerNames =
      candidate.inputLayerNames && typeof candidate.inputLayerNames === "object"
        ? Object.fromEntries(
            Object.entries(candidate.inputLayerNames).filter(
              ([, name]) => typeof name === "string",
            ),
          )
        : undefined;
    const outputLayerNames = Array.isArray(candidate.outputLayerNames)
      ? candidate.outputLayerNames.filter((name): name is string => typeof name === "string")
      : undefined;
    let parameters: Record<string, unknown> =
      candidate.parameters && typeof candidate.parameters === "object"
        ? { ...(candidate.parameters as Record<string, unknown>) }
        : {};
    const migrated = Object.hasOwn(LEGACY_H3_PROCESSING_TOOL_IDS, toolId)
      ? LEGACY_H3_PROCESSING_TOOL_IDS[toolId]
      : undefined;
    if (migrated) {
      toolId = migrated;
      if (parameters.dggsType == null) parameters = { ...parameters, dggsType: "h3" };
    }
    runs.push({
      id,
      kind,
      toolId,
      toolName: normalizeString(candidate.toolName) || toolId,
      engine: normalizeString(candidate.engine),
      parameters,
      ...(inputLayerNames && Object.keys(inputLayerNames).length > 0 ? { inputLayerNames } : {}),
      ...(outputLayerNames?.length ? { outputLayerNames } : {}),
      ...(normalizeString(candidate.inputPath)
        ? { inputPath: normalizeString(candidate.inputPath) }
        : {}),
      ...(normalizeString(candidate.outputPath)
        ? { outputPath: normalizeString(candidate.outputPath) }
        : {}),
      startedAt: normalizeString(candidate.startedAt),
      ...(Number.isFinite(candidate.durationMs)
        ? { durationMs: Math.max(0, Number(candidate.durationMs)) }
        : {}),
      // Only an explicit "success" earns the green checkmark; a missing or
      // corrupted status from hand-edited JSON degrades to "error" rather than
      // presenting an indeterminate run as having succeeded.
      status: candidate.status === "success" ? "success" : "error",
      ...(normalizeString(candidate.error) ? { error: normalizeString(candidate.error) } : {}),
      ...normalizeProcessingRunProvenance(candidate),
    });
  }
  if (runs.length === 0) return null;
  return runs.slice(-MAX_PROCESSING_HISTORY);
}

/**
 * Coerce an untrusted (possibly hand-edited) camera object into a valid
 * {@link MapViewState}, falling back to the default view for missing parts.
 */
export function normalizeMapViewState(value: unknown): MapViewState {
  const fallback = createDefaultMapView();
  if (!value || typeof value !== "object") return fallback;
  const candidate = value as Partial<MapViewState>;
  const center = Array.isArray(candidate.center) ? candidate.center : fallback.center;
  // Clamp to MapLibre's valid ranges (matching normalizeStoryChapter) so a
  // hand-edited project file can't store an out-of-range camera that jumpTo
  // would silently clamp or reject, leaving the saved state inconsistent with
  // what lands on screen. Bearing wraps into [0, 360).
  const view: MapViewState = {
    center: [
      clampCoordinate(normalizeNumber(center[0], fallback.center[0]), -180, 180),
      clampCoordinate(normalizeNumber(center[1], fallback.center[1]), -90, 90),
    ],
    zoom: clamp(normalizeNumber(candidate.zoom, fallback.zoom), 0, 24),
    bearing: ((normalizeNumber(candidate.bearing, fallback.bearing) % 360) + 360) % 360,
    pitch: clamp(normalizeNumber(candidate.pitch, fallback.pitch), 0, 85),
  };
  if (
    Array.isArray(candidate.bbox) &&
    candidate.bbox.length === 4 &&
    candidate.bbox.every((n) => Number.isFinite(n))
  ) {
    view.bbox = [
      Number(candidate.bbox[0]),
      Number(candidate.bbox[1]),
      Number(candidate.bbox[2]),
      Number(candidate.bbox[3]),
    ];
  }
  return view;
}

/**
 * Coerce an untrusted `mapLayout` into a valid {@link MapGridLayout}. Returns
 * null when absent or effectively single-pane so default projects stay
 * byte-identical (the field is only written when the grid is larger than 1x1).
 */
export function normalizeMapLayout(value: unknown): MapGridLayout | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<MapGridLayout>;
  const rows = clamp(Math.floor(normalizeNumber(candidate.rows, 1)), 1, MAX_MAP_GRID_DIM);
  const cols = clamp(Math.floor(normalizeNumber(candidate.cols, 1)), 1, MAX_MAP_GRID_DIM);
  if (rows * cols <= 1) return null;
  const syncLayers = normalizeBoolean(candidate.syncLayers, false);
  const emptyCells = clamp(
    Math.floor(normalizeNumber(candidate.emptyCells, 0)),
    0,
    rows * cols - 1,
  );
  return {
    rows,
    cols,
    syncView: normalizeBoolean(candidate.syncView, DEFAULT_MAP_GRID_LAYOUT.syncView),
    ...(syncLayers ? { syncLayers: true } : {}),
    ...(emptyCells > 0 ? { emptyCells } : {}),
  };
}

/**
 * Coerce an untrusted `primaryRenderer` into a known engine id (issue #2217).
 *
 * Returns null for the default 2D map — absent, unknown, or an explicit
 * `"maplibre"` — because the field is only written when it is not the default,
 * so a MapLibre project serializes byte-identically to before this existed.
 * The return type is narrowed to `"cesium" | "mapbox" | "arcgis" | null` rather
 * than the full {@link MapRendererKind} for that reason: `"maplibre"` is never a
 * result.
 */
export function normalizePrimaryRenderer(value: unknown): "cesium" | "mapbox" | "arcgis" | null {
  return value === "cesium" || value === "mapbox" || value === "arcgis" ? value : null;
}

/**
 * Coerce an untrusted `secondaryMapViews` array into valid
 * {@link SecondaryMapView} records, dropping entries without a usable id and
 * de-duplicating by id. Returns null when none are valid.
 */
export function normalizeSecondaryMapViews(value: unknown): SecondaryMapView[] | null {
  if (!Array.isArray(value)) return null;
  const views: SecondaryMapView[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<SecondaryMapView>;
    const id = normalizeString(candidate.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = normalizeString(candidate.label);
    // Only the known engine ids survive; an absent/unknown value is omitted so
    // the pane defaults to the 2D map (back-compat with pre-globe projects).
    /* eslint-disable local/no-renderer-kind-checks -- validates a renderer name */
    const viewKind =
      candidate.viewKind === "cesium" ||
      candidate.viewKind === "maplibre" ||
      candidate.viewKind === "mapbox" ||
      candidate.viewKind === "arcgis"
        ? candidate.viewKind
        : undefined;
    /* eslint-enable local/no-renderer-kind-checks */
    const layerStyles = normalizeLayerStyles(candidate.layerStyles);
    const layerFilters = normalizeLayerFilters(candidate.layerFilters);
    views.push({
      id,
      view: normalizeMapViewState(candidate.view),
      ...(label ? { label } : {}),
      ...(viewKind ? { viewKind } : {}),
      layerVisibility: normalizeLayerVisibility(candidate.layerVisibility),
      ...(layerStyles ? { layerStyles } : {}),
      ...(layerFilters ? { layerFilters } : {}),
    });
  }
  return views.length > 0 ? views : null;
}

/** Coerce an untrusted per-layer filter map into `Record<string, LayerQuickFilter[]>`. */
function normalizeLayerFilters(value: unknown): Record<string, LayerQuickFilter[]> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entries = Object.entries(value)
    .map(([layerId, filters]) => [layerId, normalizeQuickFilters(filters)] as const)
    .filter(([, filters]) => filters.length > 0);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Coerce an untrusted per-layer visibility map into `Record<string, boolean>`. */
function normalizeLayerVisibility(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object") return {};
  const entries: Array<[string, boolean]> = [];
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "boolean") entries.push([key, raw]);
  }
  return Object.fromEntries(entries);
}

/** Coerce an untrusted per-layer style override map into `Record<string, SecondaryLayerStyleOverride>`. */
function normalizeLayerStyles(
  value: unknown,
): Record<string, SecondaryLayerStyleOverride> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entries: Array<[string, SecondaryLayerStyleOverride]> = [];
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizeSecondaryLayerStyleOverride(raw);
    if (normalized) entries.push([key, normalized]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const OVERVIEW_POSITIONS = new Set<OverviewMapPosition>([
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
]);
const OVERVIEW_DATASET_MODES = new Set<OverviewMapDatasetMode>(["same", "custom", "basemap"]);

/** Coerce an untrusted `overviewMap` config into a valid {@link OverviewMapConfig}, or null. */
export function normalizeOverviewMapConfig(value: unknown): OverviewMapConfig | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<OverviewMapConfig>;
  const position =
    typeof candidate.position === "string" &&
    OVERVIEW_POSITIONS.has(candidate.position as OverviewMapPosition)
      ? (candidate.position as OverviewMapPosition)
      : DEFAULT_OVERVIEW_MAP_CONFIG.position;
  const datasetMode =
    typeof candidate.datasetMode === "string" &&
    OVERVIEW_DATASET_MODES.has(candidate.datasetMode as OverviewMapDatasetMode)
      ? (candidate.datasetMode as OverviewMapDatasetMode)
      : DEFAULT_OVERVIEW_MAP_CONFIG.datasetMode;
  const width = Math.round(
    clamp(
      normalizeNumber(candidate.width, DEFAULT_OVERVIEW_MAP_CONFIG.width),
      OVERVIEW_MAP_WIDTH_BOUNDS.min,
      OVERVIEW_MAP_WIDTH_BOUNDS.max,
    ),
  );
  const height = Math.round(
    clamp(
      normalizeNumber(candidate.height, DEFAULT_OVERVIEW_MAP_CONFIG.height),
      OVERVIEW_MAP_HEIGHT_BOUNDS.min,
      OVERVIEW_MAP_HEIGHT_BOUNDS.max,
    ),
  );
  const zoomOffset = clamp(
    normalizeNumber(candidate.zoomOffset, DEFAULT_OVERVIEW_MAP_CONFIG.zoomOffset),
    OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS.min,
    OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS.max,
  );
  const seen = new Set<string>();
  const layerIds: string[] = [];
  if (Array.isArray(candidate.layerIds)) {
    for (const raw of candidate.layerIds) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      layerIds.push(trimmed);
    }
  }
  const basemapStyleUrl =
    typeof candidate.basemapStyleUrl === "string" && candidate.basemapStyleUrl.trim()
      ? candidate.basemapStyleUrl.trim()
      : undefined;
  return {
    visible: normalizeBoolean(candidate.visible, DEFAULT_OVERVIEW_MAP_CONFIG.visible),
    collapsed: normalizeBoolean(candidate.collapsed, DEFAULT_OVERVIEW_MAP_CONFIG.collapsed),
    position,
    width,
    height,
    zoomOffset,
    datasetMode,
    layerIds,
    ...(basemapStyleUrl ? { basemapStyleUrl } : {}),
  };
}

/** True when `config` matches {@link DEFAULT_OVERVIEW_MAP_CONFIG} and can be omitted on save. */
export function isDefaultOverviewMapConfig(config: OverviewMapConfig): boolean {
  return (
    config.visible === DEFAULT_OVERVIEW_MAP_CONFIG.visible &&
    config.collapsed === DEFAULT_OVERVIEW_MAP_CONFIG.collapsed &&
    config.position === DEFAULT_OVERVIEW_MAP_CONFIG.position &&
    config.width === DEFAULT_OVERVIEW_MAP_CONFIG.width &&
    config.height === DEFAULT_OVERVIEW_MAP_CONFIG.height &&
    config.zoomOffset === DEFAULT_OVERVIEW_MAP_CONFIG.zoomOffset &&
    config.datasetMode === DEFAULT_OVERVIEW_MAP_CONFIG.datasetMode &&
    config.layerIds.length === 0 &&
    config.basemapStyleUrl === undefined
  );
}

/**
 * Reconcile a parsed grid layout with its secondary panes so the store invariant
 * holds: `secondaryMapViews.length === rows * cols - 1 - emptyCells`. Surplus
 * panes are dropped; missing panes are filled by cloning the primary map, except
 * in the cells the layout says are empty. A null/absent layout (or a 1x1 grid)
 * collapses to the single-map default.
 */
export function resolveMapGrid(
  layout: MapGridLayout | null,
  secondaryViews: SecondaryMapView[] | null,
  primary: { mapView: MapViewState },
): { mapLayout: MapGridLayout; secondaryMapViews: SecondaryMapView[] } {
  if (!layout) {
    return { mapLayout: { ...DEFAULT_MAP_GRID_LAYOUT }, secondaryMapViews: [] };
  }
  const { emptyCells = 0, ...grid } = layout;
  const room = grid.rows * grid.cols - 1;
  let views = (secondaryViews ?? []).slice(0, room);
  const desired = room - emptyCells;
  if (views.length < desired) {
    const seen = new Set(views.map((v) => v.id));
    const additions: SecondaryMapView[] = [];
    for (let i = views.length; i < desired; i++) {
      let id = `secondary-${i}`;
      // Append a counter (rather than growing the string) so a crafted file
      // with colliding ids resolves in O(1) per attempt instead of O(n).
      let suffix = 0;
      while (seen.has(id)) id = `secondary-${i}-${++suffix}`;
      seen.add(id);
      additions.push({
        id,
        view: { ...primary.mapView },
        layerVisibility: {},
      });
    }
    views = [...views, ...additions];
  }
  // A file that lists a pane for a cell it calls empty keeps the pane.
  const empty = room - views.length;
  return {
    mapLayout: empty > 0 ? { ...grid, emptyCells: empty } : grid,
    secondaryMapViews: views,
  };
}

/** A 3- or 6-digit hex color, the only widget color format we persist. */
const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Upper bound for a persisted histogram bin count, mirroring the chart
 * renderer's clamp (`MAX_HISTOGRAM_BINS` in the desktop app's chart helpers). */
const MAX_PERSISTED_BINS = 50;

/** Upper bound for a persisted list-widget row limit, mirroring the widget
 * editor's row-count input (`max={500}` in `WidgetEditorDialog`). */
const MAX_PERSISTED_LIST_ROWS = 500;

// Spelled as a Record so adding a member to DashboardWidgetType fails to
// compile until it is listed here. A plain array accepted a short list
// silently, and a type missing from it makes normalizeWidgets drop every widget
// of that type — which is how selector widgets vanished on save and reload.
const DASHBOARD_WIDGET_TYPES = Object.keys({
  histogram: true,
  scatter: true,
  bar: true,
  line: true,
  box: true,
  pie: true,
  indicator: true,
  selector: true,
  list: true,
} satisfies Record<DashboardWidgetType, true>) as readonly DashboardWidgetType[];
const DASHBOARD_WIDGET_AGGREGATIONS: readonly DashboardWidgetAggregation[] = [
  "count",
  "sum",
  "mean",
];
const INDICATOR_AGGREGATIONS: readonly IndicatorAggregation[] = [
  "count",
  "sum",
  "mean",
  "min",
  "max",
  "median",
];

/** Bookmarks kept per project, as the panel's own default limit allows. */
export const MAX_PROJECT_BOOKMARKS = 500;

const SAFE_BOOKMARK_ID_RE = /^[^"'<>\\\r\n]+$/;

function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

/**
 * Coerce an untrusted `bookmarkGroups` array into valid folders: drops entries
 * without a string id and de-duplicates by id. A missing name becomes
 * "Folder"; `collapsed` defaults to false.
 *
 * @param value Raw `bookmarkGroups` value from the project JSON.
 * @returns The folders (possibly empty).
 */
export function normalizeBookmarkGroups(value: unknown): ProjectBookmarkGroup[] {
  if (!Array.isArray(value)) return [];
  const groups: ProjectBookmarkGroup[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || !SAFE_BOOKMARK_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    groups.push({
      id,
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name : "Folder",
      collapsed: entry.collapsed === true,
    });
  }
  return groups;
}

/**
 * Coerce an untrusted `bookmarks` array into valid saved views: drops entries
 * without a string id or a finite, in-range camera, de-duplicates by id, wraps
 * the bearing into 0-360, and drops a `groupId` that names no folder in
 * `groups`. Keeps at most {@link MAX_PROJECT_BOOKMARKS}.
 *
 * @param value Raw `bookmarks` value from the project JSON.
 * @param groups The project's (normalized) folders.
 * @returns The bookmarks (possibly empty).
 */
export function normalizeBookmarks(
  value: unknown,
  groups: readonly ProjectBookmarkGroup[] = [],
): ProjectBookmark[] {
  if (!Array.isArray(value)) return [];
  const groupIds = new Set(groups.map((group) => group.id));
  const bookmarks: ProjectBookmark[] = [];
  const seen = new Set<string>();
  const finite = (input: unknown): number | null =>
    typeof input === "number" && Number.isFinite(input) ? input : null;
  for (const raw of value) {
    if (bookmarks.length >= MAX_PROJECT_BOOKMARKS) break;
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const lng = finite(entry.lng);
    const lat = finite(entry.lat);
    const zoom = finite(entry.zoom);
    if (
      !id ||
      !SAFE_BOOKMARK_ID_RE.test(id) ||
      seen.has(id) ||
      lng === null ||
      lat === null ||
      zoom === null
    )
      continue;
    if (lng < -180 || lng > 180 || lat < -90 || lat > 90 || zoom < 0 || zoom > 24) continue;
    seen.add(id);
    const pitch = Math.min(85, Math.max(0, finite(entry.pitch) ?? 0));
    const bearing = (((finite(entry.bearing) ?? 0) % 360) + 360) % 360;
    const bookmark: ProjectBookmark = {
      id,
      name: typeof entry.name === "string" ? entry.name : "",
      lng,
      lat,
      zoom,
      pitch,
      bearing,
      createdAt: finite(entry.createdAt) ?? 0,
    };
    // Folder ids are trimmed, so compare a trimmed groupId with them.
    const groupId = typeof entry.groupId === "string" ? entry.groupId.trim() : "";
    if (groupId && groupIds.has(groupId)) bookmark.groupId = groupId;
    if (entry.extra && typeof entry.extra === "object" && !Array.isArray(entry.extra)) {
      bookmark.extra = entry.extra as Record<string, unknown>;
    }
    bookmarks.push(bookmark);
  }
  return bookmarks;
}

/**
 * The `bookmarks`/`bookmarkGroups` project fields for normalized input, each
 * omitted when empty so a bookmark-less project stays free of the keys.
 */
function bookmarkFields(
  rawBookmarks: unknown,
  rawGroups: unknown,
): { bookmarks?: ProjectBookmark[]; bookmarkGroups?: ProjectBookmarkGroup[] } {
  const bookmarkGroups = normalizeBookmarkGroups(rawGroups);
  const bookmarks = normalizeBookmarks(rawBookmarks, bookmarkGroups);
  return {
    ...(bookmarks.length > 0 ? { bookmarks } : {}),
    ...(bookmarkGroups.length > 0 ? { bookmarkGroups } : {}),
  };
}

/**
 * Coerce an untrusted (possibly hand-edited) `widgets` array into valid
 * {@link DashboardWidget} records. Drops widgets without a usable id, layer id,
 * or recognized chart type, de-duplicates by id, and keeps only the optional
 * keys that are present and well-typed (the Dashboard panel falls back to
 * sensible defaults for anything missing). Returns `null` when there is nothing
 * worth persisting, so a widget-less project stays free of the key.
 *
 * @param value Raw `widgets` value from the project JSON.
 * @returns Normalized widgets, or `null` when none survive.
 */
export function normalizeWidgets(value: unknown): DashboardWidget[] | null {
  if (!Array.isArray(value)) return null;
  const widgets: DashboardWidget[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<DashboardWidget>;
    const id = normalizeString(candidate.id).trim();
    const layerId = normalizeString(candidate.layerId).trim();
    if (!id || !layerId || seen.has(id)) continue;
    const type = candidate.type;
    if (!type || !DASHBOARD_WIDGET_TYPES.includes(type)) continue;
    seen.add(id);
    const widget: DashboardWidget = { id, layerId, type };
    const title = normalizeString(candidate.title).trim();
    if (title) widget.title = title;
    const color = normalizeString(candidate.color).trim();
    if (HEX_COLOR.test(color)) widget.color = color;
    const field = normalizeString(candidate.field).trim();
    if (field) widget.field = field;
    const xField = normalizeString(candidate.xField).trim();
    if (xField) widget.xField = xField;
    const yField = normalizeString(candidate.yField).trim();
    if (yField) widget.yField = yField;
    if (typeof candidate.bins === "number" && Number.isFinite(candidate.bins)) {
      // Persist only a sane positive bin count; the histogram renderer clamps to
      // [1, 50], so mirror that here rather than round-tripping 0 or huge values.
      const bins = Math.trunc(candidate.bins);
      if (bins >= 1) widget.bins = Math.min(MAX_PERSISTED_BINS, bins);
    }
    const category = normalizeString(candidate.category).trim();
    if (category) widget.category = category;
    if (
      candidate.aggregation &&
      DASHBOARD_WIDGET_AGGREGATIONS.includes(candidate.aggregation) &&
      // A pie has no "average"; the renderer would silently treat mean as sum,
      // so drop it here and let the default (count) stand for hand-edited files.
      !(type === "pie" && candidate.aggregation === "mean")
    ) {
      widget.aggregation = candidate.aggregation;
    }
    const valueField = normalizeString(candidate.valueField).trim();
    if (valueField) widget.valueField = valueField;
    // Indicator widget fields (issue #1381). Only an indicator reads them, so
    // drop them elsewhere rather than round-tripping dead configuration.
    if (type === "indicator") {
      if (
        candidate.indicatorAggregation &&
        INDICATOR_AGGREGATIONS.includes(candidate.indicatorAggregation)
      ) {
        widget.indicatorAggregation = candidate.indicatorAggregation;
      }
      // Prefix/suffix are not trimmed: a leading/trailing space is intentional
      // (e.g. " ha" or "$ ").
      const prefix = normalizeString(candidate.prefix);
      if (prefix) widget.prefix = prefix;
      const suffix = normalizeString(candidate.suffix);
      if (suffix) widget.suffix = suffix;
    }
    // Selector widget fields (issue #1381). Only a selector reads the flag, and
    // false is the default, so persist it only when it is on.
    if (type === "selector" && candidate.multiple === true) {
      widget.multiple = true;
    }
    // List widget fields (issue #1381). normalizeWidgets also runs on the save
    // path (projectFromStore), so dropping these would blank a list widget the
    // moment its project is saved — the renderer falls back to "no data"
    // without listFields.
    if (type === "list") {
      if (Array.isArray(candidate.listFields)) {
        const listFields = candidate.listFields
          .map((entry) => normalizeString(entry).trim())
          .filter((entry) => entry !== "");
        if (listFields.length > 0) widget.listFields = listFields;
      }
      const sortBy = normalizeString(candidate.sortBy).trim();
      if (sortBy) widget.sortBy = sortBy;
      if (candidate.sortDir === "asc" || candidate.sortDir === "desc") {
        widget.sortDir = candidate.sortDir;
      }
      if (typeof candidate.limit === "number" && Number.isFinite(candidate.limit)) {
        // Clamp to the editor's range so a hand-edited 0 or 10_000 cannot reach
        // the renderer.
        const limit = Math.trunc(candidate.limit);
        if (limit >= 1) widget.limit = Math.min(MAX_PERSISTED_LIST_ROWS, limit);
      }
    }
    widgets.push(widget);
  }
  return widgets.length > 0 ? widgets : null;
}

/**
 * Clamp an untrusted dashboard column count into the supported range, falling
 * back to the default for a missing or non-finite value.
 *
 * @param value Raw `dashboardColumns` value from the project JSON.
 * @returns An integer column count within [MIN, MAX].
 */
export function normalizeDashboardColumns(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_DASHBOARD_COLUMNS;
  }
  return Math.max(MIN_DASHBOARD_COLUMNS, Math.min(MAX_DASHBOARD_COLUMNS, Math.trunc(value)));
}

/**
 * Coerce an untrusted `interaction` block into a {@link ProjectInteraction}.
 *
 * Layer ids are kept even when no such layer exists: the block is replayed
 * against whatever layers the project has when it opens, and the loader drops
 * the ones it cannot find. Control names are kept as written for the same
 * reason; the app ignores names it does not know.
 *
 * @param value - Raw `interaction` value from the project JSON or the store.
 * @returns The normalized block, or null when it carries nothing to apply.
 */
export function normalizeProjectInteraction(value: unknown): ProjectInteraction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as { identify?: unknown; controls?: unknown };
  const result: ProjectInteraction = {};
  if (raw.identify === null) {
    result.identify = null;
  } else if (typeof raw.identify === "string" && raw.identify) {
    result.identify = raw.identify;
  } else if (Array.isArray(raw.identify)) {
    const ids = [
      ...new Set(raw.identify.filter((id): id is string => typeof id === "string" && !!id)),
    ];
    if (ids.length > 0) result.identify = ids;
  }
  if (raw.controls && typeof raw.controls === "object" && !Array.isArray(raw.controls)) {
    const controls: Record<string, boolean | ProjectControlSetting> = {};
    for (const [name, shown] of Object.entries(raw.controls)) {
      if (!name) continue;
      if (typeof shown === "boolean") {
        controls[name] = shown;
        continue;
      }
      // `{ visible, ...options }` (issue #3241). Options are kept as written,
      // like the names: the app validates them when it applies them.
      if (!shown || typeof shown !== "object" || Array.isArray(shown)) continue;
      const setting = shown as Record<string, unknown>;
      if (typeof setting.visible !== "boolean") continue;
      if (!isSafeRecordKey(name)) continue;
      const kept: ProjectControlSetting = { visible: setting.visible };
      for (const [option, value] of Object.entries(setting)) {
        if (!isSafeRecordKey(option)) continue;
        if (
          typeof value === "string" ||
          typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value))
        ) {
          kept[option] = value;
        }
      }
      controls[name] = kept;
    }
    if (Object.keys(controls).length > 0) result.controls = controls;
  }
  return "identify" in result || result.controls ? result : null;
}

function normalizeProjectPreferences(preferences: unknown): ProjectPreferences {
  if (!preferences || typeof preferences !== "object") {
    return DEFAULT_PROJECT_PREFERENCES;
  }

  const candidate = preferences as Partial<ProjectPreferences>;
  const map = candidate.map ?? {};
  // Every MapPreferences field is normalized explicitly below, so the map
  // object is not spread in: that would forward unknown keys from a
  // hand-edited project file straight into app state.
  return {
    map: {
      ...DEFAULT_PROJECT_PREFERENCES.map,
      ...((map as Partial<ProjectPreferences["map"]>).geoEditor !== undefined
        ? {
            geoEditor: normalizeGeoEditorSettings(
              (map as Partial<ProjectPreferences["map"]>).geoEditor,
            ),
          }
        : {}),
      bounds: normalizeBounds((map as Partial<ProjectPreferences["map"]>).bounds),
      minZoom: normalizeNumber(
        (map as Partial<ProjectPreferences["map"]>).minZoom,
        DEFAULT_PROJECT_PREFERENCES.map.minZoom,
      ),
      maxZoom: normalizeNumber(
        (map as Partial<ProjectPreferences["map"]>).maxZoom,
        DEFAULT_PROJECT_PREFERENCES.map.maxZoom,
      ),
      maxPitch: normalizeNumber(
        (map as Partial<ProjectPreferences["map"]>).maxPitch,
        DEFAULT_PROJECT_PREFERENCES.map.maxPitch,
      ),
      restrictBounds: Boolean((map as Partial<ProjectPreferences["map"]>).restrictBounds),
      renderWorldCopies: normalizeBoolean(
        (map as Partial<ProjectPreferences["map"]>).renderWorldCopies,
        true,
      ),
      projection:
        (map as Partial<ProjectPreferences["map"]>).projection === "mercator"
          ? "mercator"
          : "globe",
      // Coerce unknown/missing bodies to Earth so measurements never break.
      ellipsoidId: getEllipsoid((map as Partial<ProjectPreferences["map"]>).ellipsoidId).id,
      scaleUnit: normalizeScaleUnit((map as Partial<ProjectPreferences["map"]>).scaleUnit),
      // Absent in every project written before #1813, and the default is off,
      // so an older project opens without the elevation lookup enabled.
      showPointerElevation: normalizeBoolean(
        (map as Partial<ProjectPreferences["map"]>).showPointerElevation,
        DEFAULT_PROJECT_PREFERENCES.map.showPointerElevation,
      ),
      // Missing means follow the saved project basemap. Do not reapply the
      // new-project Streets default after a user has selected a shared style.
      mapboxStyleUrl:
        normalizeString((map as Partial<ProjectPreferences["map"]>).mapboxStyleUrl) || undefined,
      arcgisBasemap:
        normalizeString((map as Partial<ProjectPreferences["map"]>).arcgisBasemap) || undefined,
      // Missing (every project before #2708) or Web Mercator is the default map.
      arcgisWkid: normalizeArcgisWkid((map as Partial<ProjectPreferences["map"]>).arcgisWkid),
      // Missing (every project before #1128) or Web Mercator is the default map.
      mapCrs: normalizeMapCrs((map as Partial<ProjectPreferences["map"]>).mapCrs),
      // Missing means follow the saved project basemap, as it does for
      // `mapboxStyleUrl` above: a project written before this field existed
      // chose nothing, and reapplying the new-project default would repaint
      // its globe with Ion imagery the next time it opened. New projects get
      // the default from `DEFAULT_PROJECT_PREFERENCES` and save it explicitly.
      cesiumBasemap: normalizeCesiumBasemap(
        (map as Partial<ProjectPreferences["map"]>).cesiumBasemap,
      ),
      // Older projects omit this field and continue to open with terrain off.
      terrainEnabled: normalizeBoolean(
        (map as Partial<ProjectPreferences["map"]>).terrainEnabled,
        DEFAULT_PROJECT_PREFERENCES.map.terrainEnabled,
      ),
      terrainIonAssetId:
        parseCesiumIonAssetId((map as Partial<ProjectPreferences["map"]>).terrainIonAssetId) ??
        undefined,
      // Absent in projects written before the terrain look was saved; they
      // keep opening with the default exaggeration and global terrain.
      terrainExaggeration: normalizeTerrainExaggeration(
        (map as Partial<ProjectPreferences["map"]>).terrainExaggeration,
      ),
      terrainSource: normalizeTerrainSource(
        (map as Partial<ProjectPreferences["map"]>).terrainSource,
      ),
      // Absent in projects written before #3470: the default for the source
      // applies (fill around a URL DEM, not around a local file).
      terrainFillOutside:
        typeof (map as Partial<ProjectPreferences["map"]>).terrainFillOutside === "boolean"
          ? (map as Partial<ProjectPreferences["map"]>).terrainFillOutside
          : undefined,
      // Kept as a free string here; the app coerces an unknown notation to
      // decimal degrees when it renders, so a hand-edited project cannot break
      // the readout.
      coordinateFormat:
        typeof (map as Partial<ProjectPreferences["map"]>).coordinateFormat === "string"
          ? ((map as Partial<ProjectPreferences["map"]>).coordinateFormat as string)
          : DEFAULT_PROJECT_PREFERENCES.map.coordinateFormat,
      // Absent in projects written before the EPSG readout existed; only a
      // positive integer survives, so a hand-edited value cannot reach proj4.
      coordinateEpsgCode: normalizeEpsgCode(
        (map as Partial<ProjectPreferences["map"]>).coordinateEpsgCode,
      ),
      // Older projects omit this field and keep fitting to newly added data.
      zoomToNewLayers: normalizeBoolean(
        (map as Partial<ProjectPreferences["map"]>).zoomToNewLayers,
        DEFAULT_PROJECT_PREFERENCES.map.zoomToNewLayers,
      ),
      // Older projects omit this field and keep off-screen feature arrows off (#3456).
      offscreenFeatureArrows: normalizeBoolean(
        (map as Partial<ProjectPreferences["map"]>).offscreenFeatureArrows,
        DEFAULT_PROJECT_PREFERENCES.map.offscreenFeatureArrows,
      ),
      // Older projects omit this field and use the default 1 m CRS transform warning threshold (#4169).
      crsTransformAccuracyThresholdMeters: normalizeCrsTransformAccuracyThreshold(
        (map as Partial<ProjectPreferences["map"]>).crsTransformAccuracyThresholdMeters,
      ),
      offscreenFeatureRelationField:
        normalizeString(
          (map as Partial<ProjectPreferences["map"]>).offscreenFeatureRelationField,
        ).trim() || undefined,
    },
    environmentVariables: Array.isArray(candidate.environmentVariables)
      ? candidate.environmentVariables
          .map(normalizeEnvironmentVariable)
          .filter((variable): variable is RuntimeEnvironmentVariable => Boolean(variable))
      : [],
    geocoding: normalizeGeocodingPreferences(candidate.geocoding),
  };
}

/**
 * Keep a stored EPSG code only when it is a positive integer.
 *
 * Args:
 *   value: The stored value, of unknown shape.
 *
 * Returns:
 *   The code, or undefined for anything else.
 */
function normalizeEpsgCode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function normalizeGeocodingPreferences(geocoding: unknown): ProjectPreferences["geocoding"] {
  if (!geocoding || typeof geocoding !== "object") {
    return { ...DEFAULT_PROJECT_PREFERENCES.geocoding, apiKeys: {} };
  }
  const candidate = geocoding as Partial<ProjectPreferences["geocoding"]>;
  const apiKeys: Record<string, string> = {};
  if (candidate.apiKeys && typeof candidate.apiKeys === "object") {
    for (const [key, value] of Object.entries(candidate.apiKeys)) {
      const normalizedKey = key.trim();
      if (normalizedKey && typeof value === "string") {
        apiKeys[normalizedKey] = value;
      }
    }
  }
  return {
    providerId:
      typeof candidate.providerId === "string" && candidate.providerId.trim()
        ? candidate.providerId.trim()
        : DEFAULT_PROJECT_PREFERENCES.geocoding.providerId,
    apiKeys,
    ...(candidate.localOnly === true && { localOnly: true }),
    forwardEndpoint:
      typeof candidate.forwardEndpoint === "string" && candidate.forwardEndpoint.trim()
        ? candidate.forwardEndpoint.trim()
        : undefined,
    reverseEndpoint:
      typeof candidate.reverseEndpoint === "string" && candidate.reverseEndpoint.trim()
        ? candidate.reverseEndpoint.trim()
        : undefined,
    email:
      typeof candidate.email === "string" && candidate.email.trim()
        ? candidate.email.trim()
        : undefined,
    ...normalizeGeocodingLocators(candidate.locators, candidate.locatorId),
  };
}

/**
 * The project's ArcGIS GeocodeServer locators, dropping malformed entries and
 * duplicate ids, plus the selected locator id when it still names one. Both are
 * omitted when there are none, so older projects round-trip unchanged.
 */
function normalizeGeocodingLocators(
  locators: unknown,
  locatorId: unknown,
): Pick<ProjectPreferences["geocoding"], "locators" | "locatorId"> {
  if (!Array.isArray(locators)) return {};
  const seen = new Set<string>();
  const result = locators
    .map(normalizeGeocodingLocator)
    .filter((locator): locator is NonNullable<typeof locator> => {
      if (!locator || seen.has(locator.id)) return false;
      seen.add(locator.id);
      return true;
    });
  if (!result.length) return {};
  return typeof locatorId === "string" && seen.has(locatorId)
    ? { locators: result, locatorId }
    : { locators: result };
}

/** Coerce an unknown value to a supported scale unit, defaulting to metric. */
function normalizeScaleUnit(value: unknown): MapScaleUnit {
  return value === "imperial" || value === "nautical" ? value : "metric";
}

function normalizeBounds(bounds: unknown): ProjectPreferences["map"]["bounds"] {
  if (
    Array.isArray(bounds) &&
    bounds.length === 4 &&
    bounds.every((value) => Number.isFinite(value))
  ) {
    // Clamp to valid lng/lat ranges so the stored bounds match what the map
    // controller applies, then keep the ordering check so an empty or
    // inverted region falls back to the default instead of being persisted.
    const west = clampCoordinate(Number(bounds[0]), -180, 180);
    const south = clampCoordinate(Number(bounds[1]), -85, 85);
    const east = clampCoordinate(Number(bounds[2]), -180, 180);
    const north = clampCoordinate(Number(bounds[3]), -85, 85);
    if (west < east && south < north) {
      return [west, south, east, north];
    }
  }

  return DEFAULT_PROJECT_PREFERENCES.map.bounds;
}

/**
 * Keep a saved terrain exaggeration only when it is a finite, non-negative
 * number; anything else falls back to the renderer default.
 *
 * Args:
 *   value: The raw `terrainExaggeration` from a project file.
 *
 * Returns:
 *   The exaggeration, or `undefined` for the default.
 */
function normalizeTerrainExaggeration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Keep a saved terrain DEM only when it is an HTTP(S) URL, the one kind of
 * source a project can reopen on another device.
 *
 * Args:
 *   value: The raw `terrainSource` from a project file.
 *
 * Returns:
 *   The trimmed URL, or `undefined` for the built-in global terrain.
 */
function normalizeTerrainSource(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}

function normalizeNumber(value: unknown, fallback: number): number {
  return Number.isFinite(value) ? Number(value) : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampCoordinate(value: number, min: number, max: number): number {
  return clamp(value, min, max);
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function normalizeEnvironmentVariable(variable: unknown): RuntimeEnvironmentVariable | null {
  if (!variable || typeof variable !== "object") return null;
  const candidate = variable as Partial<RuntimeEnvironmentVariable>;
  const key = typeof candidate.key === "string" ? candidate.key.trim() : "";
  if (!key || !ENVIRONMENT_VARIABLE_NAME_PATTERN.test(key)) return null;

  return {
    key,
    value: typeof candidate.value === "string" ? candidate.value : "",
    enabled: normalizeBoolean(candidate.enabled, true),
    ...(candidate.secret === false ? { secret: false } : {}),
  };
}

const PROJECT_PLUGIN_CONTROL_POSITIONS = new Set<ProjectPluginControlPosition>([
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
]);

function normalizeProjectPlugins(plugins: unknown): ProjectPluginState | null {
  if (!plugins || typeof plugins !== "object") return null;

  const candidate = plugins as Partial<ProjectPluginState>;
  const manifestUrls = Array.isArray(candidate.manifestUrls)
    ? uniqueStrings(candidate.manifestUrls).filter(isAllowedPluginManifestUrl)
    : [];
  const activePluginIds = Array.isArray(candidate.activePluginIds)
    ? uniqueStrings(candidate.activePluginIds)
    : [];
  const mapControlPositions: Record<string, ProjectPluginControlPosition> = {};
  const settings: Record<string, unknown> = {};

  if (candidate.mapControlPositions && typeof candidate.mapControlPositions === "object") {
    for (const [pluginId, position] of Object.entries(candidate.mapControlPositions)) {
      const trimmedId = typeof pluginId === "string" ? pluginId.trim() : "";
      if (
        trimmedId.length > 0 &&
        trimmedId !== "__proto__" &&
        PROJECT_PLUGIN_CONTROL_POSITIONS.has(position as ProjectPluginControlPosition)
      ) {
        mapControlPositions[trimmedId] = position as ProjectPluginControlPosition;
      }
    }
  }

  if (candidate.settings && typeof candidate.settings === "object") {
    for (const [pluginId, value] of Object.entries(candidate.settings)) {
      const trimmedId = typeof pluginId === "string" ? pluginId.trim() : "";
      if (trimmedId.length > 0 && trimmedId !== "__proto__" && isJsonCompatible(value)) {
        settings[trimmedId] = value;
      }
    }
  }

  return {
    manifestUrls,
    activePluginIds,
    mapControlPositions,
    settings,
  };
}

// Plugin manifest URLs lead to fetched and executed code, so both the
// Settings dialog and project-file loading enforce the same scheme rule:
// HTTPS, or HTTP on a loopback host for local development.
export function isAllowedPluginManifestUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return (
      protocol === "https:" ||
      (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))
    );
  } catch {
    return false;
  }
}

function uniqueStrings(values: unknown[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const value of values) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
  }

  return normalized;
}

function isJsonCompatible(value: unknown): boolean {
  if (value === null) return true;

  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object":
      if (Array.isArray(value)) return value.every(isJsonCompatible);
      if (!isPlainObject(value)) return false;
      return Object.values(value).every(isJsonCompatible);
    default:
      return false;
  }
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Browser byte URLs belong to the live session, never a saved project. */
function withoutLocalRasterBytes(layer: GeoLibreLayer): GeoLibreLayer {
  if (layer.metadata?.localBytesUrl === undefined) return layer;
  const { localBytesUrl: _localBytesUrl, ...metadata } = layer.metadata;
  return { ...layer, metadata };
}

/**
 * Drop a Zarr layer's request headers. They authenticate the store (a bearer
 * token, an API key), so they are credentials: the Zarr adds keep them in a
 * session-only map the renderer reads (`registerZarrHeaders` in
 * @geolibre/map), but a project saved before that change carries them on
 * `source` (opengeos/GeoLibre#2643). Not applied on parse, so such a project
 * still authenticates for the session it is opened in.
 *
 * @param layer - Any layer.
 * @returns The layer without `source.headers` when it is a Zarr layer, else
 *   the same object.
 */
function withoutZarrHeaders(layer: GeoLibreLayer): GeoLibreLayer {
  if (layer.type !== "zarr" || layer.source?.headers === undefined) return layer;
  const { headers: _headers, ...source } = layer.source;
  return { ...layer, source };
}

function withoutRuntimeGeoArrow(layer: GeoLibreLayer): GeoLibreLayer {
  if (layer.geoarrow === undefined && layer.datasetId === undefined) return layer;
  const skipMaterialize =
    layer.geojson !== undefined ||
    layer.metadata.localFileReloadable === true ||
    layer.metadata.transientGeojson === true ||
    (layer.metadata.externalNativeLayer === true &&
      (hasRestorableSourceUrl(layer) || layer.metadata.sourceKind === "maplibre-gl-vector"));
  const materialized = skipMaterialize ? layer.geojson : materializeLayerGeoJson(layer);
  const { geoarrow: _geoarrow, datasetId: _datasetId, ...rest } = layer;
  return materialized && rest.geojson === undefined ? { ...rest, geojson: materialized } : rest;
}

/**
 * Strip the session-only state every serializer must leave out, whether or not
 * the project came through `projectFromStore`.
 *
 * @param layer - Any layer.
 * @returns The layer as it may be written to a project file.
 */
function portableLayer(layer: GeoLibreLayer): GeoLibreLayer {
  return withoutRuntimeGeoArrow(withoutZarrHeaders(withoutLocalRasterBytes(layer)));
}

/**
 * The path of a URL, or `""` when it does not parse (not a loadable URL). A
 * protocol-relative URL (`//host/...`) is read against https.
 */
function urlPath(url: string): string {
  try {
    return new URL(url.trim(), "https://geolibre.invalid").pathname;
  } catch {
    return "";
  }
}

/** Source kind of an ArcGIS I3S scene layer (`arcgis-i3s-tiles.ts` in the plugins). */
const ARCGIS_I3S_SOURCE_KIND = "arcgis-i3s";
/**
 * The path of an ArcGIS scene service or one of its layers:
 * `.../SceneServer`, `.../SceneServer/layers/<n>`, or a Building Scene Layer's
 * `.../layers/<n>/sublayers/<m>`. Narrower on purpose than the 3D Tiles
 * panel's check, `isArcgisI3sSceneLayerUrl` in `three-d-tiles.ts`: a
 * `tileset.json` stored under a `SceneServer` folder, or a query that mentions
 * one, stays a tileset.
 */
const I3S_SCENE_SERVER_PATH_RE = /\/SceneServer(\/layers\/\d+(\/sublayers\/\d+)?)?\/?$/i;

/**
 * Re-file a 3D Tiles record whose URL is an ArcGIS scene service as an I3S
 * scene layer (issue #3377).
 *
 * The app draws a scene layer only when its source kind is `arcgis-i3s`. The
 * Python `add_3d_tiles()` used to write a SceneServer URL as a plain tileset
 * (`3d-tiles-url`), which the 3D Tiles control then loads as a `tileset.json`,
 * so nothing drew. This gives such a record the shape the app's 3D Tiles panel
 * writes (`createArcgisI3sStoreLayer`), keeping its id, name and settings.
 *
 * @param layer - A layer from a project file.
 * @returns The layer, re-filed as an I3S scene layer when it is a misfiled one.
 */
export function withI3sSceneLayerKind(layer: GeoLibreLayer): GeoLibreLayer {
  const url = layer.source?.url;
  if (
    layer.type !== "3d-tiles" ||
    layer.metadata?.sourceKind !== "3d-tiles-url" ||
    typeof url !== "string" ||
    !I3S_SCENE_SERVER_PATH_RE.test(urlPath(url))
  ) {
    return layer;
  }
  const { status: _status, panelCollapsed: _panelCollapsed, ...metadata } = layer.metadata;
  return {
    ...layer,
    source: { ...layer.source, type: ARCGIS_I3S_SOURCE_KIND },
    metadata: {
      ...metadata,
      customLayerType: ARCGIS_I3S_SOURCE_KIND,
      externalDeckLayer: true,
      externalNativeLayer: true,
      identifiable: false,
      nativeLayerIds: [`${layer.id}-deck`],
      sourceKind: ARCGIS_I3S_SOURCE_KIND,
    },
  };
}

function normalizeLayer(layer: GeoLibreLayer): GeoLibreLayer {
  layer = withI3sSceneLayerKind(withRasterSourceDefaults(withoutLocalRasterBytes(layer)));
  // `capabilities` is split off the spread rather than overwritten: a raw value
  // that normalizes to nothing (`{}`, an array, a string, an object with no
  // boolean flag) must not survive into the normalized layer and be written
  // back out on the next save.
  const {
    capabilities: rawCapabilities,
    connection: rawConnection,
    savedView: rawSavedView,
    filterExpression: rawFilterExpression,
    descriptiveMetadata: rawDescriptiveMetadata,
    derivation: rawDerivation,
    geoarrow: _rawGeoarrow,
    datasetId: _rawDatasetId,
    ...rest
  } = layer;
  const capabilities = normalizeLayerCapabilities(rawCapabilities);
  const connection = normalizeLayerConnection(rawConnection, layer.id);
  const savedView = supportsServerSavedViews(layer)
    ? normalizeSavedViewMetadata(rawSavedView)
    : undefined;
  // Same split for the user-authored catalog metadata: a block that cleans to
  // nothing (every field blank) is dropped rather than round-tripped.
  const descriptiveMetadata = normalizeLayerDescriptiveMetadata(rawDescriptiveMetadata);
  const derivation = normalizeLayerDerivation(rawDerivation);
  const filterExpression =
    Array.isArray(rawFilterExpression) &&
    rawFilterExpression.length > 0 &&
    validateMapExpression(JSON.stringify(rawFilterExpression), { expectedType: "boolean" }).ok
      ? rawFilterExpression
      : undefined;
  const rawStyle: Partial<LayerStyle> =
    layer.style && typeof layer.style === "object" && !Array.isArray(layer.style)
      ? layer.style
      : {};
  const rawLabels =
    rawStyle.labels && typeof rawStyle.labels === "object" && !Array.isArray(rawStyle.labels)
      ? rawStyle.labels
      : undefined;

  // Batches are runtime caches. A hydrated batch cannot be verified against
  // the saved GeoJSON, so the `geoarrow` batch split off above is always
  // discarded to avoid rendering stale data.
  return {
    ...rest,
    style: {
      ...DEFAULT_LAYER_STYLE,
      ...rawStyle,
      labels: { ...DEFAULT_LAYER_STYLE.labels, ...rawLabels },
    },
    visible: layer.visible ?? true,
    opacity: clampOpacity(layer.opacity, 1),
    metadata: layer.metadata ?? {},
    source: layer.source ?? {},
    ...(capabilities ? { capabilities } : {}),
    ...(connection ? { connection } : {}),
    ...(savedView ? { savedView } : {}),
    ...(filterExpression ? { filterExpression } : {}),
    ...(descriptiveMetadata ? { descriptiveMetadata } : {}),
    ...(derivation ? { derivation } : {}),
  };
}

export function normalizeProjectComments(rawComments: unknown): ProjectComment[] {
  if (!Array.isArray(rawComments)) return [];
  const result: ProjectComment[] = [];
  for (const item of rawComments) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    if (typeof c.id !== "string" || !c.id) continue;

    if (!c.anchor || typeof c.anchor !== "object") continue;
    const anchorObj = c.anchor as Record<string, unknown>;
    let anchor: CommentAnchor;
    if (
      anchorObj.type === "point" &&
      Array.isArray(anchorObj.lngLat) &&
      anchorObj.lngLat.length === 2 &&
      typeof anchorObj.lngLat[0] === "number" &&
      typeof anchorObj.lngLat[1] === "number"
    ) {
      anchor = { type: "point", lngLat: [anchorObj.lngLat[0], anchorObj.lngLat[1]] };
    } else if (
      anchorObj.type === "feature" &&
      typeof anchorObj.layerId === "string" &&
      (typeof anchorObj.featureId === "string" || typeof anchorObj.featureId === "number")
    ) {
      const featLngLat =
        Array.isArray(anchorObj.lngLat) &&
        anchorObj.lngLat.length === 2 &&
        typeof anchorObj.lngLat[0] === "number" &&
        typeof anchorObj.lngLat[1] === "number"
          ? ([anchorObj.lngLat[0], anchorObj.lngLat[1]] as [number, number])
          : undefined;
      anchor = {
        type: "feature",
        layerId: anchorObj.layerId,
        featureId: anchorObj.featureId,
        ...(featLngLat ? { lngLat: featLngLat } : {}),
      };
    } else {
      continue;
    }

    const authorObj =
      c.author && typeof c.author === "object" ? (c.author as Record<string, unknown>) : {};
    const HEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
    const author: CommentAuthor = {
      name:
        typeof authorObj.name === "string" && authorObj.name.trim()
          ? authorObj.name.trim()
          : "Anonymous",
      color:
        typeof authorObj.color === "string" && HEX.test(authorObj.color.trim())
          ? authorObj.color.trim()
          : "#3b82f6",
    };

    const replies: CommentReply[] = [];
    if (Array.isArray(c.replies)) {
      for (const rItem of c.replies) {
        if (!rItem || typeof rItem !== "object") continue;
        const r = rItem as Record<string, unknown>;
        if (typeof r.id !== "string" || !r.id) continue;
        const rAuthorObj =
          r.author && typeof r.author === "object" ? (r.author as Record<string, unknown>) : {};
        replies.push({
          id: r.id,
          author: {
            name:
              typeof rAuthorObj.name === "string" && rAuthorObj.name.trim()
                ? rAuthorObj.name.trim()
                : "Anonymous",
            color:
              typeof rAuthorObj.color === "string" && HEX.test(rAuthorObj.color.trim())
                ? rAuthorObj.color.trim()
                : "#3b82f6",
          },
          body: typeof r.body === "string" ? r.body : "",
          createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
        });
      }
    }

    result.push({
      id: c.id,
      anchor,
      author,
      body: typeof c.body === "string" ? c.body : "",
      createdAt: typeof c.createdAt === "string" ? c.createdAt : new Date().toISOString(),
      resolved: Boolean(c.resolved),
      replies,
    });
  }
  return result;
}

export function projectFromStore(state: {
  projectName: string;
  mapView: MapViewState;
  basemapStyleUrl: string;
  basemapVisible: boolean;
  basemapOpacity: number;
  blankBackgroundColor?: string | null;
  basemapLabelLanguage?: string;
  layers: GeoLibreLayer[];
  selectedLayerId?: string | null;
  layerGroups?: LayerGroup[];
  preferences: ProjectPreferences;
  plugins?: ProjectPluginState | null;
  legend?: LegendConfig | null;
  printLayout?: PrintLayoutConfig | null;
  storymap?: StoryMap | null;
  models?: ProcessingModel[] | null;
  processingHistory?: ProcessingRun[] | null;
  obia?: Record<string, unknown> | null;
  widgets?: DashboardWidget[] | null;
  appParameters?: AppParameter[] | null;
  bookmarks?: ProjectBookmark[] | null;
  bookmarkGroups?: ProjectBookmarkGroup[] | null;
  dashboardColumns?: number;
  mapLayout?: MapGridLayout;
  secondaryMapViews?: SecondaryMapView[];
  primaryMapLabel?: string;
  primaryRenderer?: MapRendererKind;
  overviewMap?: OverviewMapConfig | null;
  /** Project-scoped Style Manager entries (the store's `projectStyleLibrary`). */
  styleLibrary?: StyleLibraryEntry[] | null;
  comments?: ProjectComment[] | null;
  /** Startup interaction state loaded with the project, written back as-is. */
  interaction?: ProjectInteraction | null;
  metadata: Record<string, unknown>;
}): GeoLibreProject {
  const layers = state.layers.filter((layer) => !isSessionOnlyLayer(layer));
  const styles: Record<string, LayerStyle> = {};
  for (const layer of layers) {
    styles[layer.id] = layer.style;
  }
  const plugins = normalizeProjectPlugins(state.plugins);
  const legend = normalizeLegendConfig(state.legend);
  // Persist the composer only once it differs from the defaults, so a project
  // that never opened Print Layout keeps its previous byte-for-byte shape.
  const printLayout = normalizePrintLayoutConfig(state.printLayout);
  const storymap = normalizeStoryMap(state.storymap);
  const models = normalizeModels(state.models);
  const processingHistory = normalizeProcessingHistory(state.processingHistory);
  const obia = normalizeObiaWorkbench(state.obia);
  const widgets = normalizeWidgets(state.widgets);
  const appParameters = normalizeAppParameters(state.appParameters);
  const comments = normalizeProjectComments(state.comments);
  const interaction = normalizeProjectInteraction(state.interaction);
  // Persist a non-default column count only; a default-layout dashboard (or a
  // widget-less project) stays free of the key for legacy readers.
  const dashboardColumns =
    state.dashboardColumns === undefined
      ? DEFAULT_DASHBOARD_COLUMNS
      : normalizeDashboardColumns(state.dashboardColumns);
  // Persist every group (including empty folders, which the UI supports). The
  // key is spread only when non-empty so legacy readers that don't recognise it
  // are unaffected; normalizeLayerGroups round-trips them back on load.
  const layerGroups = state.layerGroups ?? [];
  // Persist the grid only when it is more than a single pane; default single-map
  // projects stay byte-identical and unaffected by this feature. The reconcile
  // keeps `secondaryMapViews` exactly `rows * cols - 1` long even if state drifted.
  const { mapLayout, secondaryMapViews } = resolveMapGrid(
    normalizeMapLayout(state.mapLayout),
    normalizeSecondaryMapViews(state.secondaryMapViews),
    { mapView: state.mapView },
  );
  const persistGrid = mapLayout.rows * mapLayout.cols > 1;
  const overviewMap = normalizeOverviewMapConfig(state.overviewMap);
  const styleLibrary = normalizeStyleLibraryEntries(state.styleLibrary);
  const selectedLayerId =
    state.selectedLayerId === null
      ? null
      : typeof state.selectedLayerId === "string" &&
          layers.some((layer) => layer.id === state.selectedLayerId)
        ? state.selectedLayerId
        : undefined;
  return {
    version: PROJECT_VERSION,
    name: state.projectName,
    mapView: state.mapView,
    basemapStyleUrl: state.basemapStyleUrl,
    basemapVisible: state.basemapVisible,
    basemapOpacity: state.basemapOpacity,
    ...(state.blankBackgroundColor ? { blankBackgroundColor: state.blankBackgroundColor } : {}),
    ...(state.basemapLabelLanguage && state.basemapLabelLanguage !== DEFAULT_BASEMAP_LABEL_LANGUAGE
      ? { basemapLabelLanguage: state.basemapLabelLanguage }
      : {}),
    layers: layers.map(prepareLayerForSave),
    ...(selectedLayerId !== undefined ? { selectedLayerId } : {}),
    ...(layerGroups.length > 0 ? { layerGroups } : {}),
    styles,
    preferences: state.preferences,
    ...(plugins ? { plugins } : {}),
    ...(legend ? { legend } : {}),
    ...(printLayout && !isDefaultPrintLayout(printLayout) ? { printLayout } : {}),
    ...(storymap ? { storymap } : {}),
    ...(models ? { models } : {}),
    ...(processingHistory ? { processingHistory } : {}),
    ...(obia ? { obia } : {}),
    ...(widgets ? { widgets } : {}),
    ...(appParameters ? { appParameters } : {}),
    ...bookmarkFields(state.bookmarks, state.bookmarkGroups),
    ...(dashboardColumns !== DEFAULT_DASHBOARD_COLUMNS ? { dashboardColumns } : {}),
    ...(persistGrid
      ? {
          mapLayout,
          secondaryMapViews,
          ...(normalizeString(state.primaryMapLabel)
            ? { primaryMapLabel: normalizeString(state.primaryMapLabel) }
            : {}),
        }
      : {}),
    // Written only for the non-default renderer, and independently of the grid:
    // a single-pane Cesium project persists `primaryRenderer` with no
    // `mapLayout`, and a MapLibre project writes neither.
    ...(normalizePrimaryRenderer(state.primaryRenderer)
      ? { primaryRenderer: normalizePrimaryRenderer(state.primaryRenderer)! }
      : {}),
    ...(overviewMap && !isDefaultOverviewMapConfig(overviewMap) ? { overviewMap } : {}),
    ...(styleLibrary.length > 0 ? { styleLibrary } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(interaction ? { interaction } : {}),
    metadata: state.metadata,
  };
}

// An external native layer can drop its persisted `geojson` only if its
// features can be reconstructed on reopen, i.e. it has a fetchable source URL
// (the Add Vector Layer / WFS / geojson-url cases). Layers loaded from local
// files or built in-memory (e.g. by a plugin's drawing/annotation control)
// have no such URL, so the persisted `geojson` is their ONLY copy and must be
// kept.
function hasRestorableSourceUrl(layer: GeoLibreLayer): boolean {
  const sourceUrl = layer.source.url;
  const originalUrl = layer.metadata.originalUrl;
  return (
    (typeof sourceUrl === "string" && sourceUrl.trim() !== "") ||
    (typeof originalUrl === "string" && originalUrl.trim() !== "")
  );
}

/**
 * Whether a layer lives only for the current session and is never written to a
 * project file. A plugin sets `metadata.sessionOnly` on a store row that mirrors
 * something it draws itself and cannot restore, such as a point cloud streamed
 * from a short-lived signed URL, so the row shows in the Layers panel while the
 * plugin runs but a reopened project carries no dead entry for it.
 *
 * @param layer - The layer to check.
 * @returns `true` when the layer must be left out of saved projects.
 */
export function isSessionOnlyLayer(layer: GeoLibreLayer): boolean {
  return layer.metadata.sessionOnly === true;
}

function prepareLayerForSave(layer: GeoLibreLayer): GeoLibreLayer {
  const hasGeometryEdits = layer.metadata.geometryEdited === true;
  layer = portableLayer(layer);
  // WFS feature URLs can contain inline authentication supplied by a plugin.
  // Persist a sanitized reference, and keep the fetched collection embedded so
  // the saved project remains renderable without storing those credentials.
  // The stripped flag is persisted alongside that sanitized reference: once the
  // reference is stored credential-free, a later save of the reopened project
  // cannot tell that the URL ever needed a secret, and would drop the embedded
  // features the reference can no longer re-fetch without it.
  let wfsCredentialsRedacted = layer.metadata.wfsCredentialsRedacted === true;
  if (layer.metadata.sourceKind === "wfs-getfeature") {
    const sourceUrl =
      typeof layer.source.url === "string"
        ? redactUrlCredentials(layer.source.url)
        : layer.source.url;
    const sourcePath =
      typeof layer.sourcePath === "string"
        ? redactUrlCredentials(layer.sourcePath)
        : layer.sourcePath;
    const originalUrl =
      typeof layer.metadata.originalUrl === "string"
        ? redactUrlCredentials(layer.metadata.originalUrl)
        : layer.metadata.originalUrl;
    const stripped =
      sourceUrl !== layer.source.url ||
      sourcePath !== layer.sourcePath ||
      originalUrl !== layer.metadata.originalUrl;
    wfsCredentialsRedacted ||= stripped;
    if (stripped) {
      layer = {
        ...layer,
        source: sourceUrl === layer.source.url ? layer.source : { ...layer.source, url: sourceUrl },
        sourcePath,
        metadata: {
          ...layer.metadata,
          ...(originalUrl === layer.metadata.originalUrl ? {} : { originalUrl }),
          wfsCredentialsRedacted: true,
        },
      };
    }
  }
  // A temporary processing output whose data is embedded in the saved project
  // is now persisted, so strip its transient unsaved marker from the saved copy.
  if (
    layer.metadata[PROCESSING_OUTPUT_METADATA_KEY] === true &&
    layerPersistedInProjectSave(layer)
  ) {
    layer = { ...layer, metadata: withoutProcessingOutputMetadata(layer.metadata) };
  }
  // This flag describes unsaved changes to the live source, not persisted
  // project state. A reference-only save reloads the original geometries;
  // carrying the flag into that project would warn about nonexistent edits.
  if (layer.metadata.geometryEdited !== undefined) {
    const { geometryEdited: _geometryEdited, ...metadata } = layer.metadata;
    layer = { ...layer, metadata };
  }
  // The live time filter is derived from the Time Slider's current date, so it
  // is transient: strip it before saving so a reopened project never starts
  // with a stale time-window filter hiding most of a layer's features. The
  // binding config in `metadata.timeBinding` persists, and the Time Slider
  // re-applies the filter the next time it activates.
  if (layer.timeFilter !== undefined) {
    const { timeFilter: _timeFilter, ...rest } = layer;
    layer = rest;
  }
  if (layer.embedFilter !== undefined) {
    const { embedFilter: _embedFilter, ...rest } = layer;
    layer = rest;
  }
  // Catalog metadata is written only when it says something: a record a
  // plugin (or an older build) left blank, or with blank fields, is cleaned or
  // dropped so an empty `descriptiveMetadata` block never reaches the file.
  if (layer.descriptiveMetadata !== undefined) {
    const { descriptiveMetadata: rawDescriptiveMetadata, ...rest } = layer;
    const descriptiveMetadata = normalizeLayerDescriptiveMetadata(rawDescriptiveMetadata);
    layer = descriptiveMetadata ? { ...rest, descriptiveMetadata } : rest;
  }

  // Some live plugin layers publish a large in-memory row model solely for
  // the Attribute Table and rebuild it from their feed on activation. Keeping
  // those rows in the store makes them queryable; embedding them in every
  // project/autosave would persist stale positions and can cross the history
  // snapshot ceiling.
  if (layer.geojson && layer.metadata.transientGeojson === true) {
    const { geojson: _geojson, ...rest } = layer;
    layer = rest;
  }

  // Live CZML feeds likewise rebuild their renderer payload on activation.
  // Persisting thousands of packets in every autosave duplicates the feed,
  // stores stale positions, and can exceed the history snapshot limit.
  if (layer.source.czmlData !== undefined && layer.metadata.transientCzml === true) {
    const { czmlData: _czmlData, ...source } = layer.source;
    layer = { ...layer, source };
  }

  // External native layers that restore their features from a source URL keep
  // a `geojson` copy on the map only for the attribute table; it is redundant
  // in a saved project and would only bloat it, so strip it. Layers without a
  // restorable URL (local-file or in-memory) keep their `geojson` because it is
  // the sole copy GeoLibre's restore path (`ensureExternalGeoJsonNativeLayer`)
  // re-renders from.
  //
  // Add Vector Layer (`maplibre-gl-vector`) layers are the exception: they are
  // restored by the control, not from `geojson` — from the file path on desktop
  // or embedded `metadata.embeddedGeoJSON` on the web. Their `geojson` is only
  // the attribute table's copy, so persisting it would silently embed the whole
  // dataset (bypassing the web embed prompt) instead of saving the path. Strip
  // it regardless of a restorable URL.
  const isVectorControlLayer = layer.metadata.sourceKind === "maplibre-gl-vector";
  if (
    layer.metadata.externalNativeLayer === true &&
    layer.geojson &&
    (hasRestorableSourceUrl(layer) || isVectorControlLayer)
  ) {
    const { geojson: _geojson, ...rest } = layer;
    layer = rest;
  }

  const wfsSourceUrl = layer.source.url;
  let hasHttpWfsSource = false;
  if (typeof wfsSourceUrl === "string") {
    try {
      const url = new URL(wfsSourceUrl);
      hasHttpWfsSource = url.protocol === "http:" || url.protocol === "https:";
    } catch {
      hasHttpWfsSource = false;
    }
  }

  // Host-managed WFS records reload through their persisted successful
  // GetFeature URL. Keep unedited feature collections reference-only in saved
  // projects. Edited geometry becomes authoritative embedded data, so omit
  // the request URL in that saved copy; otherwise a later save/reopen could
  // replace the edits with the service response.
  if (
    layer.type === "geojson" &&
    layer.metadata.sourceKind === "wfs-getfeature" &&
    layer.geojson &&
    hasHttpWfsSource
  ) {
    if (hasGeometryEdits) {
      const { url: _url, ...source } = layer.source;
      layer = { ...layer, source };
    } else if (!wfsCredentialsRedacted) {
      const { geojson: _geojson, ...rest } = layer;
      // Credential-bearing references are deliberately kept with their data.
      layer = rest;
    }
  }

  // An Add Vector Layer layer GeoLibre adopted (`maplibre-gl-vector-adopted`,
  // ADOPTED_VECTOR_SOURCE_KIND in @geolibre/plugins) holds its features in
  // `geojson`, but a URL-backed one saves the URL and is re-read through the
  // control on reopen, like the control layer it was. A browser-picked file has
  // no URL and keeps its features, like a drag-and-drop layer.
  if (
    layer.geojson &&
    layer.metadata.sourceKind === "maplibre-gl-vector-adopted" &&
    hasRestorableSourceUrl(layer)
  ) {
    const { geojson: _geojson, ...rest } = layer;
    layer = rest;
  }

  // A local-file layer the desktop host can re-read from its absolute path on
  // reopen (a drag-dropped or Add Data vector file) does not embed its features
  // either: the path is saved and the data is reloaded from disk. The flag is
  // only set when a real path was captured (desktop), so a web project — which
  // cannot re-read a path — never sets it and keeps the embedded copy.
  if (layer.geojson && layer.metadata.localFileReloadable === true) {
    const { geojson: _geojson, ...rest } = layer;
    layer = rest;
  }

  // A plain GeoJSON layer whose features were fetched from its `source.data` /
  // `source.url` on restore saves the reference it was opened with, not the
  // fetched copy, so the file stays as small as the one that was opened and
  // the next open fetches current data. An edit replaces the collection, so
  // edited features are no longer "fetched" and are embedded like any other.
  // Unless the reference carries a credential: Save redacts it from the URL
  // (redactProjectCredentials), so the reopened file could not fetch the data
  // again and would come back empty. Keep the features, as WFS does above.
  const referenceCarriesCredentials = [layer.source.data, layer.source.url].some(
    (value) => typeof value === "string" && redactUrlCredentials(value) !== value,
  );
  if (layer.geojson && isFetchedGeoJson(layer.geojson) && !referenceCarriesCredentials) {
    const { geojson: _geojson, ...rest } = layer;
    layer = rest;
  }

  if (layer.type === "wms") {
    const tiles = layer.source.tiles;
    if (!Array.isArray(tiles)) return layer;
    const portableTiles = tiles.map((tile) => portableWmsTileUrl(tile));
    return portableTiles.some((tile, index) => tile !== tiles[index])
      ? { ...layer, source: { ...layer.source, tiles: portableTiles } }
      : layer;
  }

  if (layer.type !== "xyz") return layer;

  const originalUrl =
    typeof layer.metadata.originalUrl === "string" && layer.metadata.originalUrl.trim()
      ? layer.metadata.originalUrl
      : typeof layer.source.url === "string" && layer.source.url.trim()
        ? layer.source.url
        : null;
  if (!originalUrl) return layer;

  const metadata = { ...layer.metadata };
  delete metadata.resolvedUrl;

  // The collapse below rewinds a resolved short URL (or a desktop protocol URL)
  // back to what the user typed, because those tile URLs are not portable. A
  // TileJSON layer is the exception: `tiles` holds the document's own https
  // templates, which are portable, while its `originalUrl` is the *document*
  // URL and carries no {z}/{x}/{y}. Collapsing onto it would leave the saved
  // layer unable to request a tile until a re-fetch succeeds — and
  // `resolveProjectXyzLayers` keeps the on-disk layer when the document is
  // unreachable, so an offline reopen would strand it. Rewind only `url`.
  const tiles = typeof layer.metadata.tilejsonUrl === "string" ? {} : { tiles: [originalUrl] };

  return {
    ...layer,
    source: {
      ...layer.source,
      ...tiles,
      url: originalUrl,
    },
    metadata,
  };
}

/**
 * The plain HTTP(S) WMS template inside the desktop app's `geolibre-wms://`
 * wrapper (its CORS-exempt native fetcher), or the tile unchanged when it is
 * not wrapped or the wrapped URL is not HTTP(S). Shared by project export and
 * the ArcGIS engine's story-export templates.
 *
 * @param tile - A tile template, wrapped or not.
 * @returns The unwrapped template, or `tile` itself.
 */
export function portableWmsTileUrl(tile: unknown): unknown {
  // Keep this protocol prefix in sync with WMS_TILE_PROTOCOL in the desktop
  // app, which packages/core cannot import without reversing dependencies.
  if (typeof tile !== "string" || !tile.startsWith("geolibre-wms://")) return tile;
  try {
    const url = new URL(tile).searchParams.get("url");
    if (!url) return tile;
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : tile;
  } catch {
    return tile;
  }
}

/**
 * The store form of one project layer: its style completed from
 * {@link DEFAULT_LAYER_STYLE} and the project's top-level `styles` entry.
 *
 * Legacy and externally-authored projects can carry a partial top-level style
 * alongside newer fields on the layer itself. Those layer fields are kept,
 * while the top-level copy stays authoritative where it explicitly supplies a
 * value.
 *
 * @param project - The project the layer belongs to (for its `styles` map).
 * @param layer - One of `project.layers`.
 * @returns A new layer record ready for the store.
 */
export function hydrateProjectLayer(
  project: Pick<GeoLibreProject, "styles">,
  layer: GeoLibreLayer,
): GeoLibreLayer {
  layer = withRasterSourceDefaults(layer);
  const topLevel = project.styles?.[layer.id];
  return {
    ...layer,
    style: topLevel
      ? { ...DEFAULT_LAYER_STYLE, ...layer.style, ...topLevel }
      : { ...DEFAULT_LAYER_STYLE, ...layer.style },
  };
}

export function applyProjectToStore(project: GeoLibreProject): {
  projectName: string;
  mapView: MapViewState;
  basemapStyleUrl: string;
  basemapVisible: boolean;
  basemapOpacity: number;
  blankBackgroundColor: string | null;
  basemapLabelLanguage: string;
  layers: GeoLibreLayer[];
  layerGroups: LayerGroup[];
  preferences: ProjectPreferences;
  projectPlugins: ProjectPluginState | null;
  legend: LegendConfig;
  printLayout: PrintLayoutConfig;
  storymap: StoryMap | null;
  models: ProcessingModel[];
  processingHistory: ProcessingRun[];
  obiaWorkbench: Record<string, unknown> | null;
  widgets: DashboardWidget[];
  appParameters: AppParameter[];
  bookmarks: ProjectBookmark[];
  bookmarkGroups: ProjectBookmarkGroup[];
  dashboardColumns: number;
  mapLayout: MapGridLayout;
  secondaryMapViews: SecondaryMapView[];
  primaryMapLabel: string;
  primaryRenderer: MapRendererKind;
  overviewMap: OverviewMapConfig;
  projectStyleLibrary: StyleLibraryEntry[];
  comments: ProjectComment[];
  projectInteraction: ProjectInteraction | null;
  metadata: Record<string, unknown>;
} {
  const layers = project.layers.map((layer) => hydrateProjectLayer(project, layer));
  // Re-normalize here (even though `parseProject` already did) because
  // `applyProjectToStore` is a public entry point also reached directly by
  // programmatic/newProject loads that never passed through `parseProject`, so
  // this stays a hardening boundary for untrusted group data. The call is
  // idempotent on already-normalized input.
  const layerGroups = normalizeLayerGroups(project.layerGroups);
  const validGroupIds = new Set(layerGroups.map((g) => g.id));
  // Drop dangling groupIds, then restore the contiguity invariant the layer
  // panel relies on, in case the project was hand-edited or produced externally
  // with a group's members interleaved among unrelated layers.
  const normalizedLayers = normalizeGroupContiguity(
    layers.map((layer) =>
      layer.groupId && !validGroupIds.has(layer.groupId) ? { ...layer, groupId: undefined } : layer,
    ),
  );
  const basemapStyleUrl = project.basemapStyleUrl;
  const basemapVisible =
    typeof project.basemapVisible === "boolean" ? project.basemapVisible : true;
  const basemapOpacity = clampOpacity(project.basemapOpacity, 1);
  const blankBackgroundColor = normalizeBlankBackgroundColor(project.blankBackgroundColor);
  const basemapLabelLanguage = normalizeBasemapLabelLanguage(project.basemapLabelLanguage);
  // Reconcile the (possibly hand-edited or programmatic) grid so the store's
  // invariant on the number of secondary panes always holds (see resolveMapGrid).
  const mapView = normalizeMapViewState(project.mapView);
  const { mapLayout, secondaryMapViews: rawSecondaryMapViews } = resolveMapGrid(
    normalizeMapLayout(project.mapLayout),
    normalizeSecondaryMapViews(project.secondaryMapViews),
    { mapView },
  );

  // Scrub cross-references that point at layers not present in the loaded
  // project (orphans from hand-editing or a partial project file).
  const existingLayerIds = new Set(normalizedLayers.map((l) => l.id));
  const widgets = normalizeWidgets(project.widgets) ?? [];
  const comments = normalizeProjectComments(project.comments);
  const legend = normalizeLegendConfig(project.legend) ?? {
    ...DEFAULT_LEGEND_CONFIG,
  };
  const rawStorymap = normalizeStoryMap(project.storymap);

  const allReferencedIds = new Set<string>();
  for (const w of widgets) allReferencedIds.add(w.layerId);
  for (const c of comments) {
    if (c.anchor.type === "feature") allReferencedIds.add(c.anchor.layerId);
  }
  for (const id of legend.order) allReferencedIds.add(id);
  for (const key of Object.keys(legend.overrides)) {
    const base = key.includes("::") ? key.slice(0, key.indexOf("::")) : key;
    allReferencedIds.add(base);
  }
  if (legend.customEntries) {
    for (const key of Object.keys(legend.customEntries)) {
      if (!key.startsWith("custom:")) allReferencedIds.add(key);
    }
  }
  for (const pane of rawSecondaryMapViews) {
    for (const id of Object.keys(pane.layerVisibility)) {
      allReferencedIds.add(id);
    }
    for (const id of Object.keys({ ...pane.layerStyles, ...pane.layerFilters })) {
      allReferencedIds.add(id);
    }
  }
  const rawOverviewMap = normalizeOverviewMapConfig(project.overviewMap) ?? {
    ...DEFAULT_OVERVIEW_MAP_CONFIG,
    layerIds: [],
  };
  for (const id of rawOverviewMap.layerIds) {
    allReferencedIds.add(id);
  }
  if (rawStorymap) {
    for (const chapter of rawStorymap.chapters) {
      for (const change of chapter.onChapterEnter) allReferencedIds.add(change.layerId);
      for (const change of chapter.onChapterExit) allReferencedIds.add(change.layerId);
    }
  }

  const orphanIds = new Set([...allReferencedIds].filter((id) => !existingLayerIds.has(id)));

  const scrubbedWidgets =
    orphanIds.size > 0 ? scrubWidgetsForRemovedLayers(widgets, orphanIds) : widgets;
  const scrubbedComments =
    orphanIds.size > 0 ? scrubCommentsForRemovedLayers(comments, orphanIds) : comments;
  const scrubbedLegend =
    orphanIds.size > 0 ? scrubLegendForRemovedLayers(legend, orphanIds) : legend;
  const secondaryMapViews =
    orphanIds.size > 0
      ? scrubSecondaryPaneLayerVisibility(rawSecondaryMapViews, orphanIds)
      : rawSecondaryMapViews;
  const overviewMap =
    orphanIds.size > 0 ? scrubOverviewMapLayerRefs(rawOverviewMap, orphanIds) : rawOverviewMap;
  const storymap =
    orphanIds.size > 0 ? scrubStorymapLayerRefs(rawStorymap, orphanIds) : rawStorymap;
  const bookmarkGroups = normalizeBookmarkGroups(project.bookmarkGroups);
  // The composer's data/atlas blocks name a layer directly rather than through
  // `allReferencedIds`, so they are scrubbed against the surviving layer set.
  const printLayout = scrubPrintLayoutForLayers(
    normalizePrintLayoutConfig(project.printLayout) ?? createDefaultPrintLayout(),
    existingLayerIds,
  );

  return {
    projectName: project.name,
    mapView,
    basemapStyleUrl,
    basemapVisible,
    basemapOpacity,
    blankBackgroundColor,
    basemapLabelLanguage,
    layers: normalizedLayers,
    layerGroups,
    preferences: normalizeProjectPreferences(project.preferences),
    projectPlugins: normalizeProjectPlugins(project.plugins),
    legend: scrubbedLegend,
    printLayout,
    storymap,
    models: normalizeModels(project.models) ?? [],
    processingHistory: normalizeProcessingHistory(project.processingHistory) ?? [],
    obiaWorkbench: normalizeObiaWorkbench(project.obia),
    widgets: scrubbedWidgets,
    appParameters: normalizeAppParameters(project.appParameters) ?? [],
    bookmarkGroups,
    bookmarks: normalizeBookmarks(project.bookmarks, bookmarkGroups),
    dashboardColumns: normalizeDashboardColumns(project.dashboardColumns),
    mapLayout,
    secondaryMapViews,
    primaryMapLabel: normalizeString(project.primaryMapLabel),
    // An unknown or absent value resolves to the 2D map, so a project written
    // before #2217 (and any hand-edited one) opens on MapLibre as before.
    primaryRenderer: normalizePrimaryRenderer(project.primaryRenderer) ?? DEFAULT_PRIMARY_RENDERER,
    overviewMap,
    projectStyleLibrary: normalizeStyleLibraryEntries(project.styleLibrary),
    comments: scrubbedComments,
    projectInteraction: normalizeProjectInteraction(project.interaction),
    metadata: project.metadata,
  };
}

/**
 * Create an unlinked copy of a project, suffixed with "(copy)" by default and
 * stripped of share-specific metadata (shareId, shareUrl, etc.).
 */
export function detachProjectCopy(
  project: GeoLibreProject,
  options: { nameSuffix?: string } = {},
): GeoLibreProject {
  const suffix = options.nameSuffix ?? "(copy)";
  const rawName = project.name.trim() || DEFAULT_PROJECT_NAME;
  const name = suffix ? (rawName.endsWith(suffix) ? rawName : `${rawName} ${suffix}`) : rawName;

  const metadata = { ...(project.metadata ?? {}) };
  for (const key of Object.keys(metadata)) {
    if (/^share/i.test(key)) {
      delete metadata[key];
    }
  }

  return {
    ...project,
    id: uuidv4(),
    name,
    metadata,
  };
}

/**
 * Create a template snapshot of a project. Optionally strips data layers while
 * keeping basemap, layer groups, styles, legend config, preferences, widgets, and
 * print layout.
 */
export function createProjectTemplate(
  project: GeoLibreProject,
  options: { name?: string; stripDataLayers?: boolean } = {},
): GeoLibreProject {
  const detached = detachProjectCopy(project, { nameSuffix: "" });
  const name = options.name?.trim() || detached.name;
  const stripDataLayers = options.stripDataLayers !== false;

  const layers = stripDataLayers ? [] : detached.layers;

  return {
    ...detached,
    name,
    layers,
    metadata: {
      ...detached.metadata,
      isTemplate: true,
    },
  };
}
