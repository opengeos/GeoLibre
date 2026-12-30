import { geoEditorFileTools, provideGeoEditorRuntime } from "../geo-editor-state";
export { setGeoEditorFileTools } from "../geo-editor-state";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import {
  planSketchAttributeUpdates,
  normalizeEditorFormProperties,
  protectEditorImportAttributes,
  editorImportAttributes,
} from "./geo-editor-sketch-attributes";
import {
  normalizeGeoEditorSettings,
  geoEditorSnapTolerancePx,
  isGeoEditorFieldName,
  circleRadiusValue,
  currentEditorIdentity,
  editorTrackingFieldNames,
  lineWidthValue,
  registerMapClickClaim,
  scaleByOpacity,
  simpleStyleNumberValue,
  strokeBlurValue,
  strokeDashValue,
  strokeOpacityPaintValue,
  styleValue,
  useAppStore,
  vectorCircleColorValue,
  vectorFillColorValue,
  vectorFillOpacityValue,
  vectorLineColorValue,
  vectorOutlineColorValue,
  vectorStrokeWidthValue,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { Geoman } from "@geoman-io/maplibre-geoman-free";
import {
  mapboxFillLayerId,
  mapboxLineLayerId,
  mapboxSourceId,
} from "@geolibre/map/style-layer-ids";
import type { Feature, FeatureCollection, MultiLineString, Position } from "geojson";
import type * as maplibregl from "maplibre-gl";
import type { AttributeSchema, GeoEditor, GeoEditorOptions } from "maplibre-gl-geo-editor";
import {
  GEOMETRY_EDIT_FID_PROPERTY,
  type EditedFeatureIds,
  type EditedFeatureProperties,
  type GeometryEditTrackingOptions,
  type ReconcileEditedFeaturesOptions,
  SKETCHES_SOURCE_KIND,
  applySyncedEditorTracking,
  canEditLayerGeometry,
  findGeometryEditFeature,
  geometryEditMetadata,
  captureEditedFeatureIds,
  captureEditedGeometries,
  captureEditedProperties,
  mercatorSegmentMidpoint,
  removeMultiLineStringVertex,
  planGeoEditorOverlayOrder,
  reconcileEditedFeatures,
  tagFeatureKeys,
} from "./geo-editor-geometry";
import {
  createValidityChecker,
  sameValidityReport,
  type GeometryValidityReport,
} from "./geo-editor-validity";
import type { MapboxGl } from "./geo-editor-mapbox";
import {
  ARCGIS_FEATURE_SOURCE_KIND,
  arcGISCopiedFeatureProperties,
  arcGISNewFeatureProperties,
  type ArcGISCreationTemplateSelection,
} from "./arcgis-defaults";
import type { ArcGISEditInfo } from "./arcgis-edits";
import {
  type ViewImportBaseline,
  type ViewImportExport,
  buildChangedExport,
  buildFullExport,
  captureViewImportBaseline,
  tagViewFeaturesForImport,
} from "./geo-editor-view-import";
import { getControlMap, isCesiumHost } from "./style-map";
import type { GeoLibreAppAPI, GeoLibreMapControlPosition, GeoLibrePlugin } from "../types";
import { GEO_EDITOR_PLUGIN_ID } from "../plugin-ids";

export { canEditLayerGeometry, SKETCHES_SOURCE_KIND } from "./geo-editor-geometry";

const SKETCHES_LAYER_NAME = "Sketches";
const SKETCHES_SOURCE_PATH = "geoeditor://sketches";
const GEOMAN_TEXT_PROPERTY = "__gm_text";
const MASSING_HEIGHT_EXPRESSION =
  '["step",["zoom"],0,12,["case",["has","height"],["max",0,["to-number",["get","height"],0]],0]]';

type PreMassingExtrusionStyle = Pick<
  GeoLibreLayer["style"],
  | "elevation3dEnabled"
  | "extrusionEnabled"
  | "extrusionHeightProperty"
  | "extrusionAdvancedStyleEnabled"
  | "extrusionHeightExpression"
>;

const preMassingExtrusionStyles = new Map<string, PreMassingExtrusionStyle>();

/**
 * User-facing strings the editor renders as copy (the draw/edit mode entries in
 * {@link GEO_EDITOR_OPTIONS} are keys, not display text). This package is
 * framework-agnostic and cannot call react-i18next's `t()` directly, so the host
 * pushes translated values via {@link setGeoEditorLabels}, the pattern used by
 * `maplibre-graticule` and `maplibre-reverse-geocode`. Defaults are English.
 */
export interface GeoEditorLabels {
  /** Header of the feature-attribute form. */
  attributePanelTitle: string;
  /** Label of the massing footprint's height field, in metres. */
  massingHeight: string;
}

export const DEFAULT_GEO_EDITOR_LABELS: GeoEditorLabels = {
  attributePanelTitle: "Feature properties",
  massingHeight: "Height (m)",
};

let geoEditorLabels: GeoEditorLabels = { ...DEFAULT_GEO_EDITOR_LABELS };

/**
 * Replace the user-facing strings (the host calls this with translations on
 * every language change). The third-party control reads its options once at
 * construction, so a language switch while the editor is open takes effect the
 * next time the plugin is activated rather than live.
 */
export function setGeoEditorLabels(next: Partial<GeoEditorLabels>): void {
  geoEditorLabels = { ...geoEditorLabels, ...next };
}

let geoEditorPosition: GeoLibreMapControlPosition = "top-left";

/**
 * The editor's tool keys claim the keydown (preventDefault on `document`), so
 * a default that matches an app bare-letter shortcut would swallow it while
 * the toolbar is open. Plain N, R and U reset the view (toolbar-commands.ts),
 * so Rectangle and Union, which default to R and U, move to Shift.
 */
const GEO_EDITOR_TOOL_SHORTCUTS = { rectangle: "shift+r", union: "shift+u" } as const;

/**
 * Find GeoLibre's tool-shortcut overrides that a shortcut change undid.
 *
 * The help panel's "Reset defaults" reloads the upstream defaults without the
 * `toolShortcuts` option, which puts Rectangle and Union back on plain R and
 * U. Any other rebinding the user picks is left alone, and an override is not
 * reapplied while another tool holds its key, since upstream would unbind that
 * tool to make room.
 *
 * Args:
 *   shortcuts: The editor's current bindings, keyed by tool mode, as
 *     `onShortcutsChange` reports them (upstream normalizes them to lowercase;
 *     compared case-insensitively anyway).
 *
 * Returns:
 *   The overrides to reapply, or null when none was undone.
 */
export function geoEditorShortcutsToRestore(
  shortcuts: Partial<Record<string, string>>,
): Partial<Record<keyof typeof GEO_EDITOR_TOOL_SHORTCUTS, string>> | null {
  const restore: Partial<Record<keyof typeof GEO_EDITOR_TOOL_SHORTCUTS, string>> = {};
  for (const [mode, override] of Object.entries(GEO_EDITOR_TOOL_SHORTCUTS) as Array<
    [keyof typeof GEO_EDITOR_TOOL_SHORTCUTS, string]
  >) {
    if (shortcuts[mode]?.toLowerCase() !== override.replace(/^shift\+/, "")) continue;
    const taken = Object.entries(shortcuts).some(
      ([other, key]) => other !== mode && key?.toLowerCase() === override,
    );
    if (!taken) restore[mode] = override;
  }
  return Object.keys(restore).length ? restore : null;
}

const GEO_EDITOR_OPTIONS = {
  collapsed: false,
  toolbarOrientation: "vertical",
  columns: 2,
  drawModes: [
    "polygon",
    "massing",
    "line",
    "rectangle",
    "circle",
    "marker",
    "freehand",
    "text_marker",
  ],
  editModes: [
    "select",
    "drag",
    "change",
    "rotate",
    "cut",
    "delete",
    "scale",
    "copy",
    "split",
    "union",
    "difference",
    "simplify",
    "delete_ring",
    "lasso",
  ],
  fileModes: ["open", "save"],
  hideGeomanControl: true,
  showFeatureProperties: true,
  enableAttributeEditing: true,
  // Leave the right-side MapLibre controls clickable while the form is open.
  attributePanelSideOffset: 54,
  // Avoid zoom/fit on Sketches restore — it retriggers style churn and races with draw.
  fitBoundsOnLoad: false,
  toolShortcuts: { ...GEO_EDITOR_TOOL_SHORTCUTS },
} satisfies Omit<
  GeoEditorOptions,
  | "position"
  | "attributePanelTitle"
  | "attributeSchema"
  | "onFeatureCreate"
  | "onFeatureEdit"
  | "onFeatureDelete"
  | "onGeoJsonLoad"
  | "onAttributeChange"
  | "onHistoryChange"
  | "onModeChange"
  | "onSelectionChange"
  | "onShortcutsChange"
>;

/**
 * The editor's heavy dependencies (Geoman and maplibre-gl-geo-editor, ~1.1 MB)
 * are imported on first activation rather than at app startup.
 */
interface GeoEditorModules {
  geoman: typeof import("@geoman-io/maplibre-geoman-free");
  editor: typeof import("maplibre-gl-geo-editor");
  mapbox: typeof import("./geo-editor-mapbox");
  cesium: typeof import("./geo-editor-cesium");
}

let geoEditorModules: GeoEditorModules | null = null;
let geoEditorModulesPromise: Promise<GeoEditorModules> | null = null;
// Bumped by deactivate so an activation still awaiting the imports does not
// mount the editor after the plugin was turned off again.
let geoEditorActivationGeneration = 0;

/**
 * Loads the editor's packages on first use. A failed load (e.g. offline) is
 * dropped so the next activation retries the import.
 *
 * @returns The loaded modules.
 */
function loadGeoEditorModules(): Promise<GeoEditorModules> {
  if (geoEditorModulesPromise) return geoEditorModulesPromise;
  const promise = Promise.all([
    import("@geoman-io/maplibre-geoman-free"),
    import("maplibre-gl-geo-editor"),
    import("./geo-editor-mapbox"),
    import("./geo-editor-cesium"),
  ]).then(([geoman, editor, mapbox, cesium]) => {
    // When the stale-chunk handler cancels Vite's preload error, the import
    // resolves to undefined instead of rejecting; treat that as a failure.
    if (!geoman || !editor || !mapbox || !cesium)
      throw new Error("The Geo Editor packages failed to load");
    geoEditorModules = { geoman, editor, mapbox, cesium };
    return geoEditorModules;
  });
  geoEditorModulesPromise = promise;
  promise.catch(() => {
    if (geoEditorModulesPromise === promise) geoEditorModulesPromise = null;
  });
  return promise;
}

let geoEditorControl: GeoEditor | null = null;
let sketchesLayerId: string | null = null;
let geoEditorStoreUnsubscribe: (() => void) | null = null;
let pluginActive = false;
let restoringSketchesToEditor = false;
let pushingSketchesToStore = false;
let appApi: GeoLibreAppAPI | null = null;
/** Map-only hide of Sketches while GeoEditor interacts; does not touch store.visible. */
let sketchesMapLayerSuppressed = false;
/** Store layer id currently suppressed on the Cesium globe, so teardown always restores it. */
let suppressedCesiumLayerId: string | null = null;
/** Union store + editor on the next sync so a partial getAll cannot drop prior sketches. */
let unionSketchesWithStoreOnNextSync = false;
/** Pending one-shot `styledata` listener, so repeated draw events don't pile up listeners. */
let pendingStyleDataListener: (() => void) | null = null;
let geomanEditSyncMap: maplibregl.Map | null = null;

/**
 * Id of the store layer currently being geometry-edited in place, or null when
 * the editor is in its default "Sketches" mode. While set, the shared editor is
 * re-targeted at this layer: the sync/display helpers resolve to it instead of
 * the Sketches layer (see `activeEditableLayer`).
 */
let editTargetLayerId: string | null = null;
/** The live Geoman instance backing the editor, used for clean teardown. */
let geomanInstance: Geoman | null = null;
/** Target layer's store visibility captured at session start, restored on end. */
let editTargetOriginalVisible: boolean | null = null;
/**
 * The target layer's attributes captured at session start, keyed by feature tag.
 *
 * Geoman rewrites any column whose name it reserves — `height`, `id`, `text`,
 * `width`, `angle`, … — into a `__gm_`-prefixed one, so without this the layer
 * comes back from a pure geometry edit with renamed columns. See
 * `GEOMAN_SHAPE_PROPERTIES` in `./geo-editor-geometry`.
 */
let editTargetOriginalProperties: EditedFeatureProperties | null = null;
/**
 * Geometry of each feature as the session loaded it, keyed by the same feature
 * tag as `editTargetOriginalProperties`. Only used when the target layer has
 * editor tracking enabled, to stamp the features the session actually changed
 * rather than every feature it loaded.
 */
let editTargetOriginalGeometries: ReadonlyMap<string, string> | null = null;
/**
 * Original `feature.id` of each loaded feature, keyed by the same feature tag,
 * so a save hands back numeric ids (such as ArcGIS object IDs) unchanged.
 */
let editTargetOriginalIds: EditedFeatureIds | null = null;
/**
 * The ArcGIS feature template the user picked for features drawn in this
 * session (#3179), or null for defaults only. Pinned for the whole session.
 */
let editTargetCreationTemplate: ArcGISCreationTemplateSelection | null = null;
/** Listeners notified when a geometry edit session starts or ends. */
const geometryEditListeners = new Set<() => void>();
/**
 * The sketches restore still running after a session ended, or null. A session
 * ends (and releases its layer) before the restore finishes, so a new session
 * waits for it.
 */
let pendingSketchesRestore: Promise<void> | null = null;

/**
 * Baseline of the features most recently loaded from a map view, keyed by their
 * view-import id and captured from the post-import (Geoman-normalized) geometry.
 * Used to compute the "changed only" export (added/modified/deleted). Null until
 * a view load happens, and cleared when the plugin deactivates.
 */
let viewImportBaseline: ViewImportBaseline | null = null;
/** Per-load id-prefix counter so appended loads cannot collide feature ids. */
let viewImportLoadCounter = 0;

const GEOMAN_EDIT_SYNC_EVENTS = ["gm:dragend", "gm:editend", "gm:rotateend"] as const;

// --- Geometry validity during editing ---------------------------------------

const EMPTY_VALIDITY_REPORT: GeometryValidityReport = {
  issues: [],
  invalidFeatures: [],
  checkedFeatures: 0,
  uncheckedRings: 0,
};
let geometryValidityReport: GeometryValidityReport = EMPTY_VALIDITY_REPORT;
// Remembers each feature's last geometry so only changed features are re-checked.
const checkGeometryValidity = createValidityChecker();
const geometryValidityListeners = new Set<() => void>();

/** The validity of the features currently in the editor (sketches or the edit target). */
export function getGeometryValidityReport(): GeometryValidityReport {
  return geometryValidityReport;
}

/** Subscribe to validity changes (for `useSyncExternalStore`). */
export function subscribeGeometryValidity(listener: () => void): () => void {
  geometryValidityListeners.add(listener);
  return () => {
    geometryValidityListeners.delete(listener);
  };
}

/**
 * Re-check the editor's collection and notify listeners when the problems
 * changed. Called after every draw/edit operation and at session start/end,
 * so a self-intersecting ring is flagged while it is being drawn. Pass the
 * collection when the caller already read it, to avoid a second read.
 */
function refreshGeometryValidity(collection?: FeatureCollection | null): void {
  const next = geoEditorControl
    ? checkGeometryValidity(collection ?? geoEditorControl.getAllFeatureCollection())
    : checkGeometryValidity(null);
  if (sameValidityReport(geometryValidityReport, next)) return;
  geometryValidityReport = next;
  for (const listener of geometryValidityListeners) {
    try {
      listener();
    } catch (error) {
      console.error("A geometry validity listener failed:", error);
    }
  }
}

/**
 * MapLibre v6 narrowed the catch-all `Map#on`/`off` overload from `type: string`
 * to `type: keyof MapEventType`, so Geoman's `gm:*` events no longer type-check
 * even though the map dispatches them. Bind through this slice instead.
 */
interface ThirdPartyEventTarget {
  on(type: string, listener: () => void): unknown;
  off(type: string, listener: () => void): unknown;
}

export { GEO_EDITOR_PLUGIN_ID };

export const maplibreGeoEditorPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("maplibre-gl-geo-editor"),

  // Geoman and the toolbar both stay on the Style Spec surface the two 2D
  // engines share once their few MapLibre object constructions are swapped for
  // mapbox-gl's (see `adaptGeomanToMapbox` and the `createPopup` option below).

  activate: (app: GeoLibreAppAPI) => {
    if (geoEditorControl || geoEditorModules) return activateGeoEditor(app);
    const generation = ++geoEditorActivationGeneration;
    return loadGeoEditorModules().then(
      () => {
        // Deactivated (or re-activated) while the packages loaded.
        if (generation !== geoEditorActivationGeneration) return false;
        return activateGeoEditor(app);
      },
      (error: unknown) => {
        console.error("[GeoLibre] Failed to load the Geo Editor", error);
        return false;
      },
    );
  },
  deactivate: (app: GeoLibreAppAPI) => {
    geoEditorActivationGeneration += 1;
    // Persist any in-progress geometry edit and restore the editor to Sketches
    // mode before tearing the control down. The write-back is synchronous; only
    // the sketches restore is async, which is moot since the control is removed
    // below, so this need not be awaited.
    if (editTargetLayerId) void endLayerGeometryEdit(app, { save: true });
    pluginActive = false;
    viewImportBaseline = null;
    unionSketchesWithStoreOnNextSync = false;
    preMassingExtrusionStyles.clear();
    setSketchesMapLayerSuppressed(false);
    showGeomanDisplayLayers();
    appApi = null;
    teardownSketchesStoreSync();
    unbindGeomanEditSync();

    if (!geoEditorControl) return;
    app.removeMapControl(geoEditorControl);
    geoEditorControl = null;
    // The last report must not outlive the editor, or its toast would.
    refreshGeometryValidity();
    void geomanInstance?.destroy({ removeSources: true });
    geomanInstance = null;
  },
  getMapControlPosition: () => geoEditorPosition,
  setMapControlPosition: (app: GeoLibreAppAPI, position: GeoLibreMapControlPosition) => {
    geoEditorPosition = position;
    if (!geoEditorControl) return;
    app.removeMapControl(geoEditorControl);
    const added = app.addMapControl(geoEditorControl, geoEditorPosition);
    if (!added) return false;
    setTimeout(() => geoEditorControl?.expand(), 0);
  },
};

/**
 * Creates (when needed) and mounts the editor. Runs once the editor's packages
 * are loaded.
 *
 * @param app - The GeoLibre app API.
 * @returns False when the editor could not be mounted.
 */
function activateGeoEditor(app: GeoLibreAppAPI): false | undefined {
  pluginActive = true;
  appApi = app;

  if (!geoEditorControl) {
    const { geoman, editor, mapbox, cesium } = geoEditorModules!;
    const mapboxMap = app.getMapboxMap?.() ?? null;
    const mapboxGl = mapboxMap ? (app.getMapboxGl?.() ?? null) : null;
    // A Mapbox map without the mapbox-gl namespace cannot host Geoman: its
    // deferred init would run MapLibre's marker and image paths on the
    // mapbox-gl map and fail. Refuse the activation rather than half-mount.
    if (mapboxMap && !mapboxGl) {
      pluginActive = false;
      appApi = null;
      return false;
    }
    const map = getControlMap(app);
    const isCesium = isCesiumHost(app);
    const createPopup = mapboxGl
      ? mapbox.mapboxGeoEditorPopupFactory(mapboxGl)
      : isCesium && map
        ? cesium.cesiumGeoEditorPopupFactory(map)
        : undefined;
    geoEditorControl = new editor.GeoEditor(getGeoEditorOptions(mapboxGl, createPopup));
    if (map) {
      geomanInstance = new geoman.Geoman(map, {
        layerStyles: geomanLayerStylesForMap(map, mapboxGl !== null, isCesium),
        settings: {
          useControlsUi: false,
          snapDistance: geoEditorSnapTolerancePx(useAppStore.getState().preferences.map.geoEditor),
        },
      });
      // Before anything else: Geoman's deferred init loads its marker image
      // through the adapter member this swaps.
      if (mapboxGl && mapboxMap) {
        mapbox.adaptGeomanToMapbox(geomanInstance, mapboxGl, mapboxMap);
      } else if (isCesium) {
        cesium.adaptGeomanToCesium(geomanInstance, () => app.getCesiumScene?.() ?? null, map);
      }
      geoEditorControl.setGeoman(geomanInstance);
      installGeomanActionPatches(geomanInstance);
      bindGeomanEditSync(map);
    }
  }

  const added = app.addMapControl(geoEditorControl, geoEditorPosition);
  if (!added) {
    geoEditorControl = null;
    pluginActive = false;
    appApi = null;
    return false;
  }

  bindSketchesStoreSync();
  void restoreSketchesLayerToEditor();
  setTimeout(() => geoEditorControl?.expand(), 0);
  return undefined;
}

/** Build the active project's form using the control's supported field schema. */
const geoEditorFieldTypeCache = new WeakMap<FeatureCollection, Map<string, Set<string>>>();

/** Discover every field so sparse columns and unsafe mixed values are accounted for. */
function geoEditorFieldTypes(collection?: FeatureCollection): Map<string, Set<string>> {
  if (!collection) return new Map();
  const cached = geoEditorFieldTypeCache.get(collection);
  if (cached) return cached;
  const candidates = new Map<string, Set<string>>();
  for (const feature of collection.features) {
    for (const [name, value] of Object.entries(feature.properties ?? {})) {
      if (!isGeoEditorFieldName(name)) continue;
      const types = candidates.get(name) ?? new Set<string>();
      if (value != null) types.add(typeof value);
      candidates.set(name, types);
    }
  }
  geoEditorFieldTypeCache.set(collection, candidates);
  return candidates;
}

function geoEditorAttributeSchema(extraFeature?: Feature): AttributeSchema {
  const schema: AttributeSchema = {
    common: [],
    polygon: [],
    line: [],
    point: [],
  };
  const settings = normalizeGeoEditorSettings(useAppStore.getState().preferences.map.geoEditor);
  const layers = useAppStore.getState().layers;
  const layer = editTargetLayerId
    ? layers.find((candidate) => candidate.id === editTargetLayerId)
    : findSketchesLayer(layers);
  const readOnly = new Set([
    ...(editorTrackingFieldNames(layer?.editorTracking) ?? []),
    ...(layer?.joins ?? []).flatMap((join) => join.addedFields ?? []),
    ...(layer?.virtualFields ?? []).flatMap((field) =>
      field.addedField ? [field.addedField] : [],
    ),
  ]);
  const baseline = geoEditorFieldTypes(layer?.geojson);
  const candidates = extraFeature
    ? new Map(Array.from(baseline, ([name, types]) => [name, new Set(types)]))
    : baseline;
  if (extraFeature) {
    for (const [name, value] of Object.entries(extraFeature.properties ?? {})) {
      if (!isGeoEditorFieldName(name)) continue;
      const types = candidates.get(name) ?? new Set<string>();
      if (value != null) types.add(typeof value);
      candidates.set(name, types);
    }
  }
  const unsafeValue = (name: string) => {
    const types = candidates.get(name);
    return (
      !!types &&
      (types.size > 1 ||
        Array.from(types).some((type) => !["string", "number", "boolean"].includes(type)))
    );
  };
  for (const field of settings.fields) {
    if (readOnly.has(field.name) || unsafeValue(field.name)) continue;
    const scope = field.geometry === "all" ? "common" : field.geometry;
    schema[scope]!.push({
      name: field.name,
      label:
        field.label ??
        (field.name === "height" && field.type === "number"
          ? geoEditorLabels.massingHeight
          : field.name),
      ...(field.type === "boolean"
        ? {
            type: "select" as const,
            options: [
              { value: "true", label: "true" },
              { value: "false", label: "false" },
            ],
          }
        : { type: field.type }),
      ...(field.name === "height" && field.type === "number" ? { min: 0, step: 0.5 } : {}),
    });
  }
  // Public table fields should be editable without first duplicating every
  // column in Settings. Explicit configuration wins for labels, types and scope.
  const configured = new Set(settings.fields.map((field) => field.name));
  for (const [name, types] of candidates) {
    if (configured.has(name) || readOnly.has(name) || unsafeValue(name)) continue;
    const type = types.values().next().value ?? "string";
    // Nested and mixed-type values stay in Other Properties as read-only,
    // since a text widget would otherwise turn their data into strings.
    if (type !== "string" && type !== "number" && type !== "boolean") continue;
    schema.common!.push({
      name,
      label: name,
      ...(type === "boolean"
        ? {
            type: "select" as const,
            options: [
              { value: "true", label: "true" },
              { value: "false", label: "false" },
            ],
          }
        : { type }),
    });
  }
  return schema;
}

export function getGeoEditorOptions(
  mapboxGl: MapboxGl | null,
  createPopupOverride?: GeoEditorOptions["createPopup"],
): GeoEditorOptions {
  const createPopup =
    createPopupOverride ??
    (mapboxGl ? geoEditorModules!.mapbox.mapboxGeoEditorPopupFactory(mapboxGl) : undefined);
  return {
    ...GEO_EDITOR_OPTIONS,
    // An empty list is safe upstream: the control merges options over its
    // defaults with a spread (so `[]` is kept) and only builds the file group
    // when `fileModes.length > 0` (maplibre-gl-geo-editor, createToolbar).
    fileModes: geoEditorFileTools ? GEO_EDITOR_OPTIONS.fileModes : [],
    // Only when present: an explicit `createPopup: undefined` would override
    // the control's MapLibre default rather than fall through to it.
    ...(createPopup ? { createPopup } : {}),
    position: geoEditorPosition,
    attributePanelTitle: geoEditorLabels.attributePanelTitle,
    attributeSchema: geoEditorAttributeSchema(),
    onFeatureCreate: (feature) => {
      geoEditorControl?.setAttributeSchema(geoEditorAttributeSchema(feature));
      unionSketchesWithStoreOnNextSync = true;
      // GeoEditor opens the attribute panel synchronously after this callback.
      // Apply the automatic-popup preference in the same deferred pass.
      // Geoman's callback payload is authoritative even if the collection read
      // still reflects the pre-create snapshot.
      queueMicrotask(() => {
        syncSketchesToStore(feature);
        applySketchesMapDisplay();
        if (
          !normalizeGeoEditorSettings(useAppStore.getState().preferences.map.geoEditor)
            .showAfterDraw
        ) {
          geoEditorControl?.closeAttributeEditor();
        }
      });
    },
    onFeatureEdit: () => {
      syncSketchesToStore();
      applySketchesMapDisplay();
    },
    onFeatureDelete: () => {
      syncSketchesToStore();
      applySketchesMapDisplay();
    },
    onGeoJsonLoad: () => {
      if (!restoringSketchesToEditor) {
        syncSketchesToStore();
      }
    },
    onAttributeChange: (event) => {
      // The control serializes every widget before this callback. Preserve
      // untouched blanks/missing fields and decode nullable boolean selects in
      // both the event feature and the copy already written into Geoman.
      const fields: Array<{ name: string; type: string }> = Object.values(
        geoEditorAttributeSchema(),
      ).flat();
      const submitted = event.newProperties;
      const normalized = normalizeEditorFormProperties(fields, event.previousProperties, submitted);
      const decoded: Record<string, unknown> = {};
      for (const field of fields) {
        if (
          normalized[field.name] !== submitted?.[field.name] ||
          Object.hasOwn(normalized, field.name) !== Object.hasOwn(submitted ?? {}, field.name)
        ) {
          decoded[field.name] = normalized[field.name];
        }
      }
      event.newProperties = normalized;
      event.feature.properties = normalized;
      if (geomanInstance && Object.keys(decoded).length) {
        const id = event.feature.properties?.__gm_id ?? event.feature.id;
        if (typeof id === "string" || typeof id === "number") {
          void geomanInstance.features
            .get(geomanInstance.features.defaultSourceName, id)
            ?.updateProperties(decoded)
            .catch((error) => console.warn("GeoEditor: normalizing form properties failed", error));
        }
      }
      syncSketchesToStore();
    },
    onHistoryChange: () => syncSketchesToStore(),
    onModeChange: () => applySketchesMapDisplay(),
    onShortcutsChange: (shortcuts) => {
      // Reapplying notifies again, but by then nothing is left to restore.
      const restore = geoEditorShortcutsToRestore(shortcuts);
      if (restore) geoEditorControl?.setToolShortcuts(restore);
    },
    onSelectionChange: (features) => {
      // Geoman renames reserved user columns on import. Restore their public
      // values before the form reads them, retaining any edits already saved
      // into the editor during this session.
      if (editTargetLayerId) {
        for (const feature of features) {
          const tag = feature.properties?.[GEOMETRY_EDIT_FID_PROPERTY];
          const original = tag == null ? undefined : editTargetOriginalProperties?.get(String(tag));
          if (original) feature.properties = { ...original, ...feature.properties };
        }
      }
      applySketchesMapDisplay();
    },
  };
}

function handleGeomanEditSync(): void {
  queueMicrotask(() => {
    syncSketchesToStore();
    applySketchesMapDisplay();
  });
}

function bindGeomanEditSync(map: maplibregl.Map): void {
  if (geomanEditSyncMap === map) return;
  unbindGeomanEditSync();
  geomanEditSyncMap = map;
  for (const eventName of GEOMAN_EDIT_SYNC_EVENTS) {
    (map as unknown as ThirdPartyEventTarget).on(eventName, handleGeomanEditSync);
  }
}

function unbindGeomanEditSync(): void {
  if (!geomanEditSyncMap) return;
  for (const eventName of GEOMAN_EDIT_SYNC_EVENTS) {
    (geomanEditSyncMap as unknown as ThirdPartyEventTarget).off(eventName, handleGeomanEditSync);
  }
  geomanEditSyncMap = null;
}

/** The parts of Geoman's change-mode `cutVertex` payload this module reads. */
interface GeomanCutVertexEvent {
  featureData: {
    getGeoJson(): Feature;
    updateGeometry(geometry: MultiLineString): Promise<void>;
  };
  markerData: {
    type: string;
    position?: { coordinate: Position; path: (string | number)[] };
  };
}

/** Geoman's change-mode action instance, as far as vertex removal goes. */
interface GeomanChangeAction {
  gm: { features: { delete(feature: unknown): Promise<void> } };
  cutVertex(event: GeomanCutVertexEvent): Promise<void>;
  fireFeatureUpdatedEvent(event: {
    sourceFeatures: unknown[];
    targetFeatures: unknown[];
    markerData: unknown;
  }): Promise<void>;
}

const MULTILINE_CUT_PATCHED = Symbol("geolibre.multiLineCut");

/**
 * Wraps the Geoman action instances GeoLibre fixes up as Geoman creates them:
 * the change-mode action's vertex removal and the shape-markers helper's
 * edge-marker placement.
 *
 * Right-click vertex removal on a MultiLineString: Geoman's change mode
 * only implements removal for LineString, Polygon and MultiPolygon, so on a
 * MultiLineString it logs "EditChange.cutVertex: feature not updated" and
 * leaves the vertex (discussion #2750). The change-mode action is created each
 * time Edit is turned on, so this hooks `actionInstances` and wraps that
 * instance's `cutVertex`; every other geometry still goes to Geoman.
 *
 * @param geoman - The Geoman instance the editor drives.
 */
export function installGeomanActionPatches(geoman: Pick<Geoman, "actionInstances">): void {
  const instances = geoman.actionInstances as Record<string, unknown>;
  geoman.actionInstances = new Proxy(instances, {
    set(target, key, value) {
      if (key === "edit__change") patchChangeAction(value);
      if (key === "helper__shape_markers") patchShapeMarkersHelper(value);
      return Reflect.set(target, key, value);
    },
  }) as Geoman["actionInstances"];
  // Geoman registers its helpers after construction today; patch one that is
  // already there in case a release starts doing it inside the constructor.
  patchShapeMarkersHelper(instances.helper__shape_markers);
}

/** One end of a Geoman shape segment. */
interface GeomanSegmentPoint {
  coordinate: Position;
  path: (string | number)[];
}

/** Geoman's shape-markers helper, as far as edge-marker placement goes. */
interface GeomanShapeMarkersHelper {
  getSegmentMiddlePosition(segment: {
    start: GeomanSegmentPoint;
    end: GeomanSegmentPoint;
  }): GeomanSegmentPoint;
}

const EDGE_MIDPOINT_PATCHED = Symbol("geolibre.edgeMidpoint");

/**
 * Places each edge's "add a vertex" marker at the edge's real midpoint
 * (#3382). Geoman unprojects the midpoint of the two ends' screen positions,
 * once, at whatever camera an edit starts with; on a zoomed-out globe that
 * strews the markers far from their edges, and they stay there. The helper is
 * registered before it builds any marker, so this runs ahead of the first one.
 * The path is built the way Geoman builds it: the start's, last index `-1`.
 *
 * @param value - The `helper__shape_markers` action instance.
 */
function patchShapeMarkersHelper(value: unknown): void {
  const helper = value as (GeomanShapeMarkersHelper & { [EDGE_MIDPOINT_PATCHED]?: true }) | null;
  if (
    !helper ||
    typeof helper.getSegmentMiddlePosition !== "function" ||
    helper[EDGE_MIDPOINT_PATCHED]
  ) {
    return;
  }
  helper[EDGE_MIDPOINT_PATCHED] = true;
  helper.getSegmentMiddlePosition = (segment) => ({
    coordinate: mercatorSegmentMidpoint(segment.start.coordinate, segment.end.coordinate),
    path: [...segment.start.path.slice(0, -1), -1],
  });
}

function patchChangeAction(value: unknown): void {
  const action = value as (GeomanChangeAction & { [MULTILINE_CUT_PATCHED]?: true }) | null;
  if (!action || typeof action.cutVertex !== "function" || action[MULTILINE_CUT_PATCHED]) return;
  action[MULTILINE_CUT_PATCHED] = true;
  const original = action.cutVertex.bind(action);
  action.cutVertex = async (event) => {
    const feature = event.featureData?.getGeoJson();
    const position = event.markerData?.position;
    if (
      event.markerData?.type !== "vertex" ||
      feature?.geometry?.type !== "MultiLineString" ||
      !position
    ) {
      return original(event);
    }
    const next = removeMultiLineStringVertex(feature.geometry, position.coordinate, position.path);
    if (next === undefined) return original(event);
    if (next === null) {
      // Same call Geoman makes when a cut leaves too few vertices: it also
      // drops the feature from the store and selection, which delete() alone
      // doesn't.
      await action.gm.features.delete(event.featureData);
      return;
    }
    await event.featureData.updateGeometry(next);
    await action.fireFeatureUpdatedEvent({
      sourceFeatures: [event.featureData],
      targetFeatures: [event.featureData],
      markerData: event.markerData,
    });
  };
}

function geomanLayerStylesForMap(map: maplibregl.Map, mapbox: boolean, cesium = false) {
  const layerStyles = structuredClone(geoEditorModules!.geoman.defaultLayerStyles);
  const textFont = textFontForMapStyle(map, mapbox ? MAPBOX_TEXT_FONT : MAPLIBRE_TEXT_FONT);

  for (const sourceLayers of Object.values(layerStyles.text_marker ?? {})) {
    for (const layer of sourceLayers) {
      if (layer.type !== "symbol") continue;
      layer.layout = {
        ...layer.layout,
        "text-font": textFont,
      };
    }
  }

  // Geoman draws the midpoint "add a vertex here" handles almost exactly like
  // real vertices (radius 6 vs 7), so editing a line looks like it multiplies
  // nodes (discussion #2750). Make the handles smaller and fainter.
  for (const sourceLayers of Object.values(layerStyles.edge_marker ?? {})) {
    for (const layer of sourceLayers) {
      if (layer.type !== "circle") continue;
      layer.paint = { ...layer.paint, ...EDGE_MARKER_PAINT };
    }
  }

  // Cesium's shadow overlay does not draw MapLibre `icon-image` symbols, so
  // add a visible circle fallback layer for `marker` shape points.
  if (cesium) {
    addCesiumMarkerCircleFallback(layerStyles);
  }

  return layerStyles;
}

/**
 * Append a circle fallback layer to Geoman's `marker` shape styles so point
 * markers render and hit-test through Cesium's shadow overlay (which does not
 * draw `icon-image` symbol layers).
 */
export function addCesiumMarkerCircleFallback(layerStyles: {
  marker?: Record<string, Array<{ type: string; paint?: Record<string, unknown> }>>;
}): void {
  for (const [sourceName, sourceLayers] of Object.entries(layerStyles.marker ?? {})) {
    if (!Array.isArray(sourceLayers) || sourceName === "gm_internal") continue;
    const isTemporary = sourceName === "gm_temporary";
    sourceLayers.push({
      type: "circle",
      paint: {
        "circle-radius": 7,
        "circle-color": isTemporary ? "#ff5600" : "#278cda",
        "circle-opacity": 0.9,
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 2,
        "circle-stroke-opacity": 1,
      },
    });
  }
}

/** Paint for Geoman's midpoint handles, distinct from its vertex markers. */
const EDGE_MARKER_PAINT = {
  "circle-radius": 4,
  "circle-opacity": 0.5,
  "circle-stroke-width": 1.5,
  "circle-stroke-opacity": 0.6,
};

/** The font stack the default MapLibre basemaps serve glyphs for. */
const MAPLIBRE_TEXT_FONT = ["Noto Sans Regular"];
/**
 * Mapbox Standard's root style carries no symbol layer to borrow a font from,
 * and Mapbox's glyph server has no Noto Sans; these are the faces it serves
 * (the same fallback the DGGS grid labels use on Mapbox).
 */
const MAPBOX_TEXT_FONT = ["Open Sans Regular", "Arial Unicode MS Regular"];

// Operators that can start a data-driven text-font expression. A bare
// ["get", "font"] is all strings, so an every(typeof === "string") check
// alone would mistake it for a font stack.
const FONT_EXPRESSION_OPERATORS = new Set([
  "literal",
  "get",
  "has",
  "at",
  "in",
  "case",
  "match",
  "coalesce",
  "step",
  "interpolate",
  "let",
  "var",
  "concat",
  "to-string",
  "string",
  "array",
  "format",
]);

function textFontForMapStyle(map: maplibregl.Map, fallback: string[]): string[] {
  for (const styleLayer of map.getStyle().layers ?? []) {
    if (styleLayer.type !== "symbol") continue;
    // Icon-only symbol layers may carry a glyph/sprite font unsuited to text.
    if (!styleLayer.layout?.["text-field"]) continue;
    const textFont = styleLayer.layout?.["text-font"];
    if (!Array.isArray(textFont)) continue;
    // Unwrap the ["literal", ["Font A", "Font B"]] expression form used by
    // many popular styles.
    const fonts =
      textFont[0] === "literal" && Array.isArray(textFont[1])
        ? (textFont[1] as unknown[])
        : (textFont as unknown[]);
    if (
      fonts.length > 0 &&
      fonts.every((font) => typeof font === "string") &&
      !FONT_EXPRESSION_OPERATORS.has(fonts[0] as string)
    ) {
      return fonts as string[];
    }
  }
  return fallback;
}

function isSketchesLayer(layer: GeoLibreLayer): boolean {
  return layer.metadata.sourceKind === SKETCHES_SOURCE_KIND;
}

function findSketchesLayer(layers: GeoLibreLayer[]): GeoLibreLayer | undefined {
  if (sketchesLayerId) {
    const tracked = layers.find((layer) => layer.id === sketchesLayerId);
    if (tracked) return tracked;
  }
  return layers.find(isSketchesLayer);
}

/**
 * The store layer the shared editor is currently bound to: the geometry-edit
 * target when a session is active, otherwise the Sketches layer. The map-display
 * helpers resolve through this so they suppress/style whichever layer the editor
 * is showing, without duplicating the suppression logic per mode.
 */
function activeEditableLayer(layers: GeoLibreLayer[]): GeoLibreLayer | undefined {
  if (editTargetLayerId) {
    return layers.find((layer) => layer.id === editTargetLayerId);
  }
  return findSketchesLayer(layers);
}

function cloneFeatureCollection(collection: FeatureCollection): FeatureCollection {
  return structuredClone(collection);
}

function featureCollectionsEquivalent(a: FeatureCollection, b: FeatureCollection): boolean {
  if (a.features.length !== b.features.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Identity of a sketch feature across two copies of the same collection — the
 * editor's and the store's — for `unionFeatureCollections` and the editor
 * tracking merge.
 *
 * The fallback hashes the geometry rather than the whole feature deliberately:
 * properties are not stable across the two copies, because the store's carries
 * the editor tracking columns and the editor's never does, so a key that read
 * them would give one feature two identities the moment it was stamped. The
 * cost is that two DISTINCT features with no `id` and no `__gm_id`, identical
 * geometry, and the same array index now collide and one wins — which is the
 * lesser problem, since the alternative silently duplicates every stamped
 * id-less feature on each sync.
 *
 * Either way the fallback cannot give a feature a stable identity ACROSS a
 * geometry change, so an id-less feature that is dragged reads as a new feature
 * and has its creation stamp reset. Nothing reaches it today: every feature in
 * this path enters through Geoman, which assigns `id`/`__gm_id` to shapes it
 * draws and to anything imported via `loadGeoJson`. That is the invariant this
 * fallback leans on — if Geoman ever stops guaranteeing it, editor tracking
 * needs a real identity here, not a better hash.
 */
function sketchFeatureKey(feature: Feature, index: number): string {
  const props = feature.properties as Record<string, unknown> | null;
  return String(feature.id ?? props?.__gm_id ?? `${JSON.stringify(feature.geometry)}@${index}`);
}

function unionFeatureCollections(...collections: FeatureCollection[]): FeatureCollection {
  const byKey = new Map<string, Feature>();
  for (const collection of collections) {
    collection.features.forEach((feature, index) => {
      byKey.set(sketchFeatureKey(feature, index), feature);
    });
  }
  return { type: "FeatureCollection", features: [...byKey.values()] };
}

/**
 * Add the feature a create callback reported unless the editor's own read
 * already holds it. The callback copy may lack, or differ from, the id Geoman
 * gives the imported feature, so besides a matching id the read counts as
 * holding it when it has more features with that exact geometry than the
 * stored Sketches had before. A separate sketch drawn on the same spot as an
 * existing one is therefore still added while the read lags.
 */
export function withCreatedSketch(
  collection: FeatureCollection,
  created: Feature,
  stored: FeatureCollection | undefined,
): FeatureCollection {
  const createdId = sketchIdentity(created);
  const createdGeometry = JSON.stringify(created.geometry);
  const coincident = (features: Feature[] = []) =>
    features.filter((feature) => JSON.stringify(feature.geometry) === createdGeometry).length;
  const present =
    (createdId != null &&
      collection.features.some(
        (feature) => String(sketchIdentity(feature)) === String(createdId),
      )) ||
    coincident(collection.features) > coincident(stored?.features);
  if (present) return collection;
  return {
    ...collection,
    features: [...collection.features, structuredClone(created)],
  };
}

function sketchIdentity(feature: Feature): unknown {
  const props = feature.properties as Record<string, unknown> | null;
  return feature.id ?? props?.__gm_id;
}

/**
 * Drop stored sketches that were saved from an id-less create callback while
 * the editor read lagged, once the editor holds them under Geoman's id. Each
 * id-bearing editor feature not already stored under its id supersedes one
 * id-less stored copy with the same geometry, so a separate sketch on the
 * same coordinates is kept.
 */
export function withoutSupersededSketchCopies(
  stored: FeatureCollection,
  editor: FeatureCollection,
): FeatureCollection {
  const storedIds = new Set(
    stored.features
      .map(sketchIdentity)
      .filter((id) => id != null)
      .map(String),
  );
  const unclaimed = new Map<string, number>();
  for (const feature of editor.features) {
    const id = sketchIdentity(feature);
    if (id == null || storedIds.has(String(id))) continue;
    const geometry = JSON.stringify(feature.geometry);
    unclaimed.set(geometry, (unclaimed.get(geometry) ?? 0) + 1);
  }
  const features = stored.features.filter((feature) => {
    if (sketchIdentity(feature) != null) return true;
    const geometry = JSON.stringify(feature.geometry);
    const remaining = unclaimed.get(geometry) ?? 0;
    if (remaining === 0) return true;
    unclaimed.set(geometry, remaining - 1);
    return false;
  });
  return features.length === stored.features.length ? stored : { ...stored, features };
}

function syncSketchesToStore(createdFeature?: Feature): void {
  if (!geoEditorControl || restoringSketchesToEditor) return;
  const current = geoEditorControl.getAllFeatureCollection();
  refreshGeometryValidity(current);

  // During a geometry-edit session edits live in the editor and are written
  // back only on save. Writing per operation would rebuild the target layer's
  // map source on every drag and disrupt Geoman's in-progress vertex editing,
  // so skip store writes here; `endLayerGeometryEdit` flushes the final state.
  if (editTargetLayerId) return;

  const store = useAppStore.getState();
  const existing = findSketchesLayer(store.layers);
  let collection = cloneFeatureCollection(current);
  if (createdFeature) collection = withCreatedSketch(collection, createdFeature, existing?.geojson);

  if (unionSketchesWithStoreOnNextSync && existing?.geojson) {
    collection = unionFeatureCollections(
      withoutSupersededSketchCopies(existing.geojson, collection),
      collection,
    );
    unionSketchesWithStoreOnNextSync = false;
  }

  // The editor holds its own copy of the features and never sees the tracking
  // columns, so they are merged back in from the store layer here rather than
  // being lost on every sync.
  if (existing && editorTrackingFieldNames(existing.editorTracking)) {
    collection = applySyncedEditorTracking(collection, existing.geojson, sketchFeatureKey, {
      config: existing.editorTracking!,
      userIdentity: currentEditorIdentity(),
    });
  }

  pushingSketchesToStore = true;
  try {
    if (existing) {
      sketchesLayerId = existing.id;
      store.updateLayer(existing.id, {
        geojson: collection,
        style: sketchesStyleForMassing(existing, collection),
      });
    } else {
      if (collection.features.length === 0) {
        return;
      }

      const id = store.addGeoJsonLayer(SKETCHES_LAYER_NAME, collection, SKETCHES_SOURCE_PATH);
      sketchesLayerId = id;
      store.updateLayer(id, {
        metadata: {
          ...useAppStore.getState().layers.find((layer) => layer.id === id)?.metadata,
          sourceKind: SKETCHES_SOURCE_KIND,
        },
        style: sketchesStyleForMassing(
          useAppStore.getState().layers.find((layer) => layer.id === id)!,
          collection,
        ),
      });
    }
  } finally {
    pushingSketchesToStore = false;
  }

  scheduleApplySketchesMapDisplay();
}

export function hasMassingFeatures(collection: FeatureCollection): boolean {
  return collection.features.some((feature) => {
    const height = feature.properties?.height;
    const numericHeight =
      typeof height === "number"
        ? height
        : typeof height === "string" && height.trim() !== ""
          ? Number(height)
          : Number.NaN;
    return (
      (feature.geometry?.type === "Polygon" || feature.geometry?.type === "MultiPolygon") &&
      Number.isFinite(numericHeight)
    );
  });
}

export function sketchesStyleForMassing(
  layer: GeoLibreLayer,
  collection: FeatureCollection,
): GeoLibreLayer["style"] {
  if (!hasMassingFeatures(collection)) {
    if (layer.style.extrusionHeightExpression !== MASSING_HEIGHT_EXPRESSION) {
      return layer.style;
    }
    // The user switched the layer out of extrusion while massing features were
    // still present (the same signal the enable path below honors). That later,
    // explicit choice outranks the pre-massing snapshot, which would otherwise
    // turn extrusion back on as the last footprint goes away.
    if (!layer.style.extrusionEnabled) {
      preMassingExtrusionStyles.delete(layer.id);
      return layer.style;
    }
    const previous = preMassingExtrusionStyles.get(layer.id);
    preMassingExtrusionStyles.delete(layer.id);
    return {
      ...layer.style,
      ...(previous ?? {
        elevation3dEnabled: false,
        extrusionEnabled: false,
        extrusionHeightProperty: "height",
        extrusionAdvancedStyleEnabled: false,
        extrusionHeightExpression: "",
      }),
    };
  }

  // Leave a style the user has taken over alone. Two shapes count as taken over:
  // an extrusion height the user's own expression is currently driving, and the
  // auto-managed expression with extrusion switched off — the Style panel's 2D /
  // 3D-elevation radios clear `extrusionEnabled` without clearing the expression,
  // so that pairing can only come from the user picking another visualization
  // mode. The first test mirrors `extrusionHeightValue`, which ignores the
  // expression unless `extrusionAdvancedStyleEnabled` is on, so a stray
  // expression left behind by a since-disabled advanced mode does not block
  // auto-management. A custom expression that is not rendering yet (extrusion
  // still off) is overwritten but recoverable: `preMassingExtrusionStyles`
  // restores it when the last massing feature goes away.
  if (layer.style.extrusionHeightExpression === MASSING_HEIGHT_EXPRESSION) {
    if (!layer.style.extrusionEnabled) return layer.style;
  } else if (
    layer.style.extrusionEnabled &&
    layer.style.extrusionAdvancedStyleEnabled &&
    layer.style.extrusionHeightExpression !== ""
  ) {
    return layer.style;
  }

  if (!preMassingExtrusionStyles.has(layer.id)) {
    preMassingExtrusionStyles.set(layer.id, {
      elevation3dEnabled: layer.style.elevation3dEnabled,
      extrusionEnabled: layer.style.extrusionEnabled,
      extrusionHeightProperty: layer.style.extrusionHeightProperty,
      extrusionAdvancedStyleEnabled: layer.style.extrusionAdvancedStyleEnabled,
      extrusionHeightExpression: layer.style.extrusionHeightExpression,
    });
  }

  return {
    ...layer.style,
    elevation3dEnabled: false,
    extrusionEnabled: true,
    extrusionHeightProperty: "height",
    extrusionAdvancedStyleEnabled: true,
    extrusionHeightExpression: MASSING_HEIGHT_EXPRESSION,
  };
}

// ---------------------------------------------------------------------------
// Loading map-view features into the editor (and exporting them)
// ---------------------------------------------------------------------------

/**
 * Whether the shared editor is ready to receive features loaded from a map view:
 * the plugin is active, the control exists, and no in-place geometry edit session
 * is holding the editor. Callers should activate the plugin first if this is
 * false because the editor was never created.
 */
export function isGeoEditorAvailableForImport(): boolean {
  return pluginActive && geoEditorControl != null && editTargetLayerId == null;
}

/**
 * Add a feature built outside Geoman's draw modes (a COGO traverse, a traced
 * boundary) to the editor as a new sketch, exactly as if it had been drawn:
 * it becomes editable in the editor and is synced to the Sketches layer.
 *
 * @param feature - A Point, LineString or Polygon feature in WGS84.
 * @returns False when the editor is not active, is holding a layer's geometry
 *   for in-place editing, or Geoman rejected the shape.
 */
export async function addFeatureToGeoEditor(feature: Feature): Promise<boolean> {
  if (!isGeoEditorAvailableForImport() || !geomanInstance) return false;
  await ensureGeomanReady();
  const geoman = geomanInstance;
  if (!geoman || !isGeoEditorAvailableForImport()) return false;
  const imported = await geoman.features.importGeoJsonFeature(
    structuredClone(feature) as Parameters<typeof geoman.features.importGeoJsonFeature>[0],
  );
  if (!imported) return false;
  unionSketchesWithStoreOnNextSync = true;
  syncSketchesToStore(imported.getGeoJson() as Feature);
  applySketchesMapDisplay();
  return true;
}

/** Number of features currently in the editor (for the load-confirm prompt). */
export function getGeoEditorFeatureCount(): number {
  if (!geoEditorControl) return 0;
  try {
    return geoEditorControl.getAllFeatureCollection().features.length;
  } catch {
    return 0;
  }
}

/** Whether a view-import baseline exists, so a "changed only" export is meaningful. */
export function hasViewImportBaseline(): boolean {
  return viewImportBaseline != null;
}

/**
 * Load features queried from a map layer in the current view into the shared
 * editor, so they become editable "Sketches". Features are normalized and tagged
 * (see `tagViewFeaturesForImport`). Public attributes are preserved through the
 * import, then synchronized to the Sketches store layer. A baseline is captured
 * from the post-import geometry for later "changed only" export.
 *
 * @param features Plain features from `queryViewLayerFeatures`.
 * @param options `replace` clears the editor first; otherwise the features are
 *   appended to whatever is already loaded.
 * @returns How many features were imported and how many were dropped as
 *   un-editable, or throws when the editor is not available.
 */
export async function loadViewFeaturesIntoEditor(
  features: Feature[],
  { replace }: { replace: boolean },
): Promise<{ imported: number; dropped: number }> {
  if (!pluginActive || !geoEditorControl) {
    throw new Error("The GeoEditor is not active.");
  }
  if (editTargetLayerId) {
    throw new Error("Finish editing the current layer's geometry before loading view features.");
  }

  await ensureGeomanReady();
  if (!geoEditorControl) throw new Error("The GeoEditor is not active.");

  const idPrefix = `view${viewImportLoadCounter++}`;
  const tagged = tagViewFeaturesForImport(features, idPrefix);
  // Bail out before touching the editor: with `replace: true`, loading an empty
  // collection (every queried feature was un-editable) would wipe whatever the
  // user already had loaded/edited (and the persisted Sketches layer). Report
  // nothing imported instead.
  if (tagged.prepared === 0) {
    return { imported: 0, dropped: tagged.dropped };
  }
  const newIds = new Set(tagged.collection.features.map((feature) => String(feature.id)));

  let collectionToLoad = tagged.collection;
  if (!replace) {
    const existing = cloneFeatureCollection(geoEditorControl.getAllFeatureCollection());
    collectionToLoad = {
      type: "FeatureCollection",
      features: [...existing.features, ...tagged.collection.features],
    };
  }

  // Import without letting Geoman claim public columns as shape parameters,
  // then sync the restored attributes to the Sketches store layer.
  await loadEditorCollection(collectionToLoad);

  // Capture the baseline from the post-import geometry: Geoman normalizes
  // coordinates on load, so comparing against the loaded values (not the raw
  // source ones) means only genuine user edits later count as "modified".
  const afterLoad = geoEditorControl.getAllFeatureCollection();
  if (replace || !viewImportBaseline) {
    viewImportBaseline = captureViewImportBaseline(afterLoad);
  } else {
    const appended = captureViewImportBaseline(afterLoad, newIds);
    for (const [id, entry] of appended) viewImportBaseline.set(id, entry);
  }

  syncSketchesToStore();
  applySketchesMapDisplay();

  return { imported: tagged.prepared, dropped: tagged.dropped };
}

/**
 * Build a GeoJSON collection to export from the editor's current features.
 * `changedOnly` diffs against the view-import baseline and returns only the
 * added/modified/deleted features (each tagged); otherwise every feature is
 * returned with editor-internal properties stripped.
 *
 * @param options Whether to export only changes, plus the editor name and ISO
 *   timestamp stamped onto changed features.
 * @returns The export result, or null when the editor is unavailable or an
 *   in-place geometry-edit session has re-targeted the editor.
 */
export function buildEditorSaveCollection(options: {
  changedOnly: boolean;
  editorName?: string;
  now: string;
}): ViewImportExport | null {
  if (!geoEditorControl) return null;
  // During an in-place "Edit geometry" session the shared editor holds the
  // target layer's features, not the loaded view features, and the view-import
  // baseline is stale. Exporting now would produce a nonsensical diff, so refuse
  // (the dialog disables Save while such a session is active).
  if (editTargetLayerId) return null;
  const collection = cloneFeatureCollection(geoEditorControl.getAllFeatureCollection());

  if (!options.changedOnly) {
    return buildFullExport(collection);
  }
  if (!viewImportBaseline) {
    return {
      collection: { type: "FeatureCollection", features: [] },
      counts: { added: 0, modified: 0, deleted: 0 },
    };
  }
  return buildChangedExport(collection, viewImportBaseline, {
    editorName: options.editorName,
    now: options.now,
  });
}

// ---------------------------------------------------------------------------
// In-place geometry editing of an existing vector layer
// ---------------------------------------------------------------------------

/** Id of the layer being geometry-edited, or null when no session is active. */
export function getGeometryEditTargetLayerId(): string | null {
  return editTargetLayerId;
}

/** How a geometry-edit session ended. */
export interface GeometryEditEnd {
  /** The layer the session edited. */
  layerId: string;
  /** True when the edits were written back to the layer. */
  saved: boolean;
}

// Every path that ends a session writes a new record here before notifying
// listeners: onEditSessionChange in the app API only trusts a record written
// since its last notification.
let lastGeometryEditEnd: GeometryEditEnd | null = null;

/**
 * How the most recent geometry-edit session ended: saved, cancelled, or
 * abandoned because its layer was removed. Set before session listeners are
 * notified, so a listener seeing a session end can read it.
 *
 * @returns The last session's end, or null before any session has ended.
 */
export function getLastGeometryEditEnd(): GeometryEditEnd | null {
  return lastGeometryEditEnd;
}

/**
 * Whether the geo editor is in a draw or edit mode that acts on right-click
 * (vertex removal, finishing a draw, the rotate popup). The map's right-click
 * menu checks this so it doesn't open over the editor's own gesture.
 *
 * @returns True while a GeoEditor draw or edit mode is enabled.
 */
export function isGeoEditorUsingRightClick(): boolean {
  return isGeoEditorInteractionMode();
}

/** Subscribe to geometry-edit session changes (for `useSyncExternalStore`). */
export function subscribeGeometryEdit(listener: () => void): () => void {
  geometryEditListeners.add(listener);
  return () => {
    geometryEditListeners.delete(listener);
  };
}

function notifyGeometryEdit(): void {
  for (const listener of geometryEditListeners) {
    // Listeners include plugin callbacks (onEditSessionChange). One that throws
    // must not keep the rest, such as the Layers panel's editing state, from
    // hearing that a session started or ended.
    try {
      listener();
    } catch (error) {
      console.error("A geometry edit session listener failed:", error);
    }
  }
}

/**
 * Write the editor's current features back to the target layer. Called only
 * when a session ends with save, so the target's map source is rebuilt once
 * rather than on every edit operation.
 *
 * @returns False when there was nothing to write to (no editor, no session, or
 *   the layer is gone), so the session isn't reported as saved.
 */
function syncEditTargetToStore(): boolean {
  if (!geoEditorControl || !editTargetLayerId) return false;

  const store = useAppStore.getState();
  const layer = store.layers.find((l) => l.id === editTargetLayerId);
  if (!layer) return false;

  const tagged = cloneFeatureCollection(geoEditorControl.getAllFeatureCollection());
  const edited = reconcileEditedFeatures(
    tagged,
    editTargetOriginalProperties ?? undefined,
    geometryEditTracking(layer),
    {
      editableFields: new Set(
        Object.values(geoEditorAttributeSchema()).flatMap((fields) =>
          fields.map((field: { name: string }) => field.name),
        ),
      ),
      originalIds: editTargetOriginalIds ?? undefined,
      originalGeometries: editTargetOriginalGeometries ?? undefined,
      prepareNewFeature: newFeaturePreparer(layer),
    },
  );

  pushingSketchesToStore = true;
  try {
    store.updateLayer(editTargetLayerId, {
      geojson: edited,
      metadata: edited.features.some(
        (feature, index) =>
          JSON.stringify(feature.properties) !==
          JSON.stringify(layer.geojson?.features[index]?.properties),
      )
        ? { ...layer.metadata, geometryEdited: true }
        : geometryEditMetadata(layer, tagged, editTargetOriginalGeometries ?? new Map()),
    });
  } finally {
    pushingSketchesToStore = false;
  }

  // Add Vector Layer control layers render from a MapLibre GeoJSON source they
  // own rather than from `layer.geojson`, so push the edits there too or the map
  // would keep showing the pre-edit geometry.
  writeBackToVectorSource(layer, edited);
  return true;
}

/**
 * How features created in a session start out on a data source that needs it:
 * on an ArcGIS feature layer a copy drops the server-assigned object ID (so it
 * saves as a new feature) and a drawn feature gets the service's creation
 * defaults, from the template picked for the session when there is one. Other
 * layers keep what the editor produced.
 */
function newFeaturePreparer(
  layer: GeoLibreLayer,
): ReconcileEditedFeaturesOptions["prepareNewFeature"] {
  if (layer.metadata.sourceKind !== ARCGIS_FEATURE_SOURCE_KIND) return undefined;
  const info = layer.metadata.arcgisEditInfo as ArcGISEditInfo | undefined;
  if (!info?.fields?.length) return undefined;
  const template = editTargetCreationTemplate ?? undefined;
  return (properties, kind) =>
    kind === "copied"
      ? arcGISCopiedFeatureProperties(info, properties)
      : arcGISNewFeatureProperties(info, properties, { template });
}

/**
 * Editor tracking options for the session's write-back, or `undefined` when the
 * target layer does not track edits (the common case, so the geometry baseline
 * is simply ignored rather than never captured).
 */
function geometryEditTracking(layer: GeoLibreLayer): GeometryEditTrackingOptions | undefined {
  if (!editorTrackingFieldNames(layer.editorTracking)) return undefined;
  return {
    config: layer.editorTracking!,
    userIdentity: currentEditorIdentity(),
    originalGeometries: editTargetOriginalGeometries ?? new Map(),
  };
}

/** Source id of an Add-Vector-Layer geojson-mode layer, or null. */
function vectorSourceIdForLayer(layer: GeoLibreLayer): string | null {
  if (layer.metadata.sourceKind !== "maplibre-gl-vector") return null;
  const sourceIds = layer.metadata.sourceIds;
  const sourceId = Array.isArray(sourceIds) ? sourceIds[0] : undefined;
  return typeof sourceId === "string" ? sourceId : null;
}

function writeBackToVectorSource(layer: GeoLibreLayer, collection: FeatureCollection): void {
  const sourceId = vectorSourceIdForLayer(layer);
  if (!sourceId) return;
  const source = getControlMap(appApi)?.getSource(sourceId) as
    | { setData?: (data: FeatureCollection) => void }
    | undefined;
  if (source && typeof source.setData === "function") {
    source.setData(collection);
  }
}

/**
 * Wait until Geoman has finished its asynchronous initialization. Geoman creates
 * its feature sources during an async `init()`, so importing features before it
 * is loaded fails with "Missing source for feature creation" and the features
 * are silently dropped (they render but cannot be edited).
 */
async function ensureGeomanReady(): Promise<void> {
  const geoman = geomanInstance;
  if (!geoman || geoman.loaded) return;
  try {
    await geoman.waitForGeomanLoaded();
  } catch (error) {
    // The caller's load will no-op safely, but a readiness wait that rejects
    // is not expected, so leave a trace in the diagnostics log.
    console.warn("Geo Editor: waiting for Geoman to load failed", error);
  }
}

// Messages Geoman and maplibre-gl-geo-editor throw when an import runs before
// Geoman's async init has finished (no instance yet, or no sources yet).
const GEOMAN_NOT_READY_MESSAGES = ["Missing source", "Geoman not initialized"];

/**
 * Logs a failed Geoman import unless it is one of the expected "not ready
 * yet" failures. The callers recover from those (a later store sync restores
 * again); anything else, such as malformed GeoJSON, would otherwise vanish.
 * The app captures `console.warn` into its diagnostics log.
 *
 * @param context Which operation failed, for the log message.
 * @param error The rejection from `loadGeoJson`.
 */
function warnUnlessGeomanNotReady(context: string, error: unknown): void {
  if (
    error instanceof Error &&
    GEOMAN_NOT_READY_MESSAGES.some((message) => error.message.includes(message))
  ) {
    return;
  }
  console.warn(`Geo Editor: ${context} failed`, error);
}

/**
 * Begin editing the geometry of an existing vector layer in place, reusing the
 * shared Geoman editor. Stashes any current sketches out of the editor, loads
 * the target layer's features (id-tagged), and re-targets the sync/display
 * helpers at the target layer. Returns false when the plugin is not active or
 * the layer is not editable.
 *
 * The target's features must already be in `layer.geojson`. Add-Vector-Layer
 * (`maplibre-gl-vector`) layers keep their features in a MapLibre source, so the
 * caller must hydrate `layer.geojson` from that source first (otherwise this
 * returns false); `canEditLayerGeometry` deliberately reports them editable
 * because that hydration is the caller's responsibility.
 *
 * `_app` is accepted for API symmetry with the other plugin entry points but is
 * not used: this function operates through the module-level `appApi`/store.
 *
 * `options.creationTemplate` pins the ArcGIS feature template that features
 * drawn in this session start from (#3179). It applies to the new session
 * only: a session already open on the layer keeps its own.
 */
export async function startLayerGeometryEdit(
  _app: GeoLibreAppAPI,
  layerId: string,
  options: { creationTemplate?: ArcGISCreationTemplateSelection } = {},
): Promise<boolean> {
  if (!pluginActive || !geoEditorControl) return false;
  // A session ended elsewhere (the toolbar's Save or Cancel) may still be
  // putting the sketches back; starting now would interleave with that.
  if (pendingSketchesRestore) {
    await pendingSketchesRestore;
    if (!pluginActive || !geoEditorControl) return false;
  }

  // Only one session at a time; finish any open one first (saving its work).
  // Await it so its sketches restore completes before the new session starts.
  if (editTargetLayerId && editTargetLayerId !== layerId) {
    await endLayerGeometryEdit(_app, { save: true });
  }
  if (editTargetLayerId === layerId) return true;

  const layer = useAppStore.getState().layers.find((candidate) => candidate.id === layerId);
  if (!layer || !canEditLayerGeometry(layer) || !layer.geojson) return false;

  // Geoman may have only just been created (the plugin was activated for this
  // edit); wait for it to finish initializing so the import below succeeds.
  await ensureGeomanReady();
  if (!pluginActive || !geoEditorControl) return false;

  // Flush sketches to the store, stash them out of the editor, and restore the
  // Sketches store layer's normal rendering (it stays visible as a plain layer
  // during the target edit).
  syncSketchesToStore();
  await clearSketchesFromEditor();
  setSketchesMapLayerSuppressed(false);

  // The store layer is left untouched until save, so Cancel simply discards the
  // editor's copy and the original geojson is still in the store.
  editTargetLayerId = layerId;
  editTargetCreationTemplate = options.creationTemplate ?? null;
  unionSketchesWithStoreOnNextSync = false;

  // Hide the target's normal rendering through the store, not via a map-layer
  // visibility toggle: the store value is authoritative for the layer sync, so
  // it survives any re-render and the editable features are shown only once
  // (through Geoman), avoiding the double-render that left some features
  // appearing editable but not interactive.
  editTargetOriginalVisible = layer.visible;
  setEditTargetStoreVisible(layerId, false);

  let loaded = false;
  restoringSketchesToEditor = true;
  try {
    const source = cloneFeatureCollection(layer.geojson);
    const tagged = tagFeatureKeys(source);
    // Snapshot the attributes before Geoman sees them: it renames any column
    // whose name it reserves (see GEOMAN_SHAPE_PROPERTIES). Keep untouched and
    // read-only values intact on save. Read from the
    // pre-tag `source` so a feature with null properties stays null.
    editTargetOriginalProperties = captureEditedProperties(tagged, source);
    editTargetOriginalGeometries = captureEditedGeometries(tagged);
    editTargetOriginalIds = captureEditedFeatureIds(tagged, source);
    await loadEditorCollection(tagged);
    loaded = true;
  } catch (error) {
    // A "Missing source" failure means Geoman is not ready yet (handled by the
    // rollback below). Log anything else so unexpected failures (e.g. malformed
    // geojson) are not silently swallowed.
    warnUnlessGeomanNotReady("startLayerGeometryEdit: loadGeoJson", error);
  } finally {
    restoringSketchesToEditor = false;
  }

  // The target layer may have been removed while `loadGeoJson` was awaited; the
  // store subscription's `abortGeometryEditSession` then already tore the session
  // down (and restored sketches). Bail out without a second teardown.
  if (editTargetLayerId !== layerId) return false;

  // If the load failed the editor is empty; do NOT keep the session active or a
  // later Save would overwrite the layer with an empty collection. Roll back:
  // restore visibility and the stashed sketches and report failure.
  if (!loaded) {
    setEditTargetStoreVisible(layerId, editTargetOriginalVisible ?? true);
    editTargetOriginalVisible = null;
    editTargetOriginalProperties = null;
    editTargetOriginalIds = null;
    editTargetCreationTemplate = null;
    editTargetOriginalGeometries = null;
    editTargetLayerId = null;
    await restoreSketchesAfterSession();
    applySketchesMapDisplay();
    return false;
  }

  geoEditorControl.setAttributeSchema(geoEditorAttributeSchema());
  geoEditorControl.enableSelectMode();
  applySketchesMapDisplay();
  // Pre-existing problems in the layer are reported at once, so the user
  // knows the session started on invalid data rather than caused it.
  refreshGeometryValidity();
  notifyGeometryEdit();
  return true;
}

/**
 * Select one feature of the active geometry-edit session in the editor, so the
 * session opened from an Identify result starts on the feature the user picked
 * (#2932). Select mode opens its attribute panel so the session can edit both
 * geometry and public properties.
 *
 * @param featureId The feature's id in the attribute table's scheme.
 * @returns True when the feature was found and selected.
 */
export function selectGeometryEditFeature(featureId: string): boolean {
  if (!pluginActive || !geoEditorControl || !editTargetLayerId) return false;
  const match = findGeometryEditFeature(geoEditorControl.getAllFeatureCollection(), featureId);
  if (!match) return false;
  geoEditorControl.enableSelectMode();
  geoEditorControl.selectFeatures([match]);
  return true;
}

/** Set the target layer's store visibility without provoking a sketches sync. */
function setEditTargetStoreVisible(layerId: string, visible: boolean): void {
  const state = useAppStore.getState();
  if (!state.layers.some((layer) => layer.id === layerId)) return;
  state.setLayerVisibility(layerId, visible);
}

/** Exit any active Geoman draw/edit mode so temporary edit features are cleared. */
function disableActiveEditModes(): void {
  // disableAllModes() is async; attach a catch so a rejection (e.g. Geoman
  // already torn down) does not surface as an unhandled promise rejection.
  geomanInstance?.disableAllModes()?.catch(() => {
    // Geoman may already be torn down.
  });
}

/**
 * Finish the active geometry edit session. With `save`, the editor's features
 * are written back to the target layer; otherwise they are discarded and the
 * layer keeps the geojson it had at session start (it was never modified). The
 * editor is returned to Sketches mode either way.
 */
export async function endLayerGeometryEdit(
  _app: GeoLibreAppAPI,
  { save }: { save: boolean },
): Promise<void> {
  if (!editTargetLayerId) return;

  // Defensive: if the control was torn down while a session id lingered, clear
  // the session state so the UI does not get stuck in the "editing" state.
  if (!geoEditorControl) {
    lastGeometryEditEnd = { layerId: editTargetLayerId, saved: false };
    editTargetLayerId = null;
    editTargetOriginalVisible = null;
    editTargetOriginalProperties = null;
    editTargetOriginalIds = null;
    editTargetCreationTemplate = null;
    editTargetOriginalGeometries = null;
    unionSketchesWithStoreOnNextSync = false;
    notifyGeometryEdit();
    return;
  }

  const targetId = editTargetLayerId;
  let saved = false;
  // Run the write-back in try/finally so a throw (e.g. from the store update)
  // cannot leave the session half-torn-down with the target layer still hidden
  // and the user unable to exit.
  try {
    if (save) saved = syncEditTargetToStore();
  } finally {
    lastGeometryEditEnd = { layerId: targetId, saved };
    editTargetLayerId = null;
    unionSketchesWithStoreOnNextSync = false;
    // Restore the target layer's normal rendering (it now reflects the saved
    // edits, or the untouched original on cancel).
    setEditTargetStoreVisible(targetId, editTargetOriginalVisible ?? true);
    editTargetOriginalVisible = null;
    // The snapshot only describes the session that just ended.
    editTargetOriginalProperties = null;
    editTargetOriginalIds = null;
    editTargetCreationTemplate = null;
    editTargetOriginalGeometries = null;
    // Await the sketches restore so a caller switching sessions does not start a
    // new edit while the previous restore is still clearing/loading the editor.
    await restoreSketchesAfterSession();
    applySketchesMapDisplay();
    refreshGeometryValidity();
    notifyGeometryEdit();
  }
}

/**
 * Tear down a session whose target layer was removed from the store mid-edit:
 * drop the editor's copy and restore Sketches without writing back to the gone
 * layer.
 */
function abortGeometryEditSession(): void {
  console.warn(
    "Geometry edit session aborted: the target layer was removed; " +
      "in-progress geometry edits were discarded.",
  );
  // The layer is gone, so there is no visibility to restore; just drop the flag.
  // (restoreSketchesAfterSession exits Geoman edit modes.)
  if (editTargetLayerId) lastGeometryEditEnd = { layerId: editTargetLayerId, saved: false };
  editTargetOriginalVisible = null;
  editTargetOriginalProperties = null;
  editTargetOriginalIds = null;
  editTargetCreationTemplate = null;
  editTargetOriginalGeometries = null;
  editTargetLayerId = null;
  unionSketchesWithStoreOnNextSync = false;
  void restoreSketchesAfterSession();
  applySketchesMapDisplay();
  notifyGeometryEdit();
}

/**
 * Clear the editor and reload the sketches stashed at session start, after
 * any restore already under way.
 *
 * @returns Resolves once the sketches are back in the editor.
 */
function restoreSketchesAfterSession(): Promise<void> {
  const restore = pendingSketchesRestore
    ? pendingSketchesRestore.then(restoreSketchesNow)
    : restoreSketchesNow();
  const settled: Promise<void> = restore
    .catch(() => undefined)
    .then(() => {
      if (pendingSketchesRestore === settled) pendingSketchesRestore = null;
    });
  pendingSketchesRestore = settled;
  return restore;
}

/** Reload current stored Sketches, including table edits made during the session. */
async function restoreSketchesNow(): Promise<void> {
  if (!geoEditorControl) {
    return;
  }
  disableActiveEditModes();
  geoEditorControl.closeAttributeEditor();
  geoEditorControl.setAttributeSchema(geoEditorAttributeSchema());
  await clearSketchesFromEditor();
  const sketches = findSketchesLayer(useAppStore.getState().layers)?.geojson;
  if (sketches?.features.length) {
    restoringSketchesToEditor = true;
    try {
      await loadEditorCollection(sketches);
    } catch (error) {
      // Geoman may not be ready; the store subscription will re-restore.
      warnUnlessGeomanNotReady("restoring sketches after an edit session", error);
    } finally {
      restoringSketchesToEditor = false;
    }
  }
}

async function restoreSketchesLayerToEditor(): Promise<void> {
  if (!geoEditorControl || !pluginActive) return;

  const layer = findSketchesLayer(useAppStore.getState().layers);
  if (!layer?.geojson?.features?.length) {
    if (layer) {
      sketchesLayerId = layer.id;
      await clearSketchesFromEditor();
      scheduleApplySketchesMapDisplay();
    }
    return;
  }

  sketchesLayerId = layer.id;
  const storeCollection = cloneFeatureCollection(layer.geojson);
  try {
    const editorCollection = geoEditorControl.getAllFeatureCollection();
    if (featureCollectionsEquivalent(editorCollection, storeCollection)) {
      scheduleApplySketchesMapDisplay();
      return;
    }
  } catch {
    // Geoman may not be ready yet.
  }

  // Attribute edits must not delete/reimport the collection: doing so can
  // discard an unfinished drawing. Update existing Geoman records in place,
  // preserving temporary geometry, selection, shape parameters and history.
  if (geomanInstance?.loaded) {
    const updates = planSketchAttributeUpdates(
      geoEditorControl.getAllFeatureCollection(),
      storeCollection,
    );
    if (updates !== null) {
      const manager = geomanInstance.features;
      const targets = updates.map((update) => ({
        update,
        feature: manager.get(manager.defaultSourceName, update.id),
      }));
      if (targets.every((target) => target.feature)) {
        // Match a reload's dismissal of stale form values without touching
        // the current draw mode or Geoman's temporary features.
        if (updates.length > 0) geoEditorControl.closeAttributeEditor();
        restoringSketchesToEditor = true;
        try {
          await Promise.all(
            targets.map(({ feature, update }) => feature!.setProperties(update.properties)),
          );
        } catch (error) {
          warnUnlessGeomanNotReady("updating Sketches attributes", error);
        } finally {
          restoringSketchesToEditor = false;
        }
        scheduleApplySketchesMapDisplay();
        return;
      }
    }
  }

  // `loadGeoJson` is async, so the guard is awaited through the load: it stays
  // set while Geoman imports and fires onGeoJsonLoad, then is cleared in
  // `finally`, preventing `syncSketchesToStore` from looping.
  restoringSketchesToEditor = true;
  try {
    await loadEditorCollection(storeCollection);
  } catch (error) {
    // Geoman may not be ready until the map style finishes loading.
    warnUnlessGeomanNotReady("loading the Sketches layer into the editor", error);
  } finally {
    restoringSketchesToEditor = false;
  }
  scheduleApplySketchesMapDisplay();
}

/** Import without renaming public columns into Geoman's internal shape keys. */
async function loadEditorCollection(collection: FeatureCollection): Promise<void> {
  if (!geoEditorControl || !geomanInstance) throw new Error("Geoman not initialized");
  const wasRestoring = restoringSketchesToEditor;
  restoringSketchesToEditor = true;
  try {
    const protectedCollection = protectEditorImportAttributes(cloneFeatureCollection(collection));
    await geoEditorControl.loadGeoJson(protectedCollection, SKETCHES_SOURCE_PATH);
    const updates: Promise<void>[] = [];
    // setProperties assigns synchronously before awaiting its source update.
    // Unwrap every feature before yielding, so transient envelopes cannot be
    // exported or synced by another browser event between individual updates.
    geomanInstance.features.forEach((feature) => {
      const properties = editorImportAttributes(feature.getGeoJson());
      if (properties) updates.push(feature.setProperties(properties));
    });
    await Promise.all(updates);
  } finally {
    restoringSketchesToEditor = wasRestoring;
  }
  if (!wasRestoring) syncSketchesToStore();
}

async function clearSketchesFromEditor(): Promise<void> {
  if (!geoEditorControl) return;
  // loadGeoJson is async (it awaits Geoman's import); keep the guard set for the
  // whole load so the onGeoJsonLoad callback it fires cannot re-enter the sync.
  restoringSketchesToEditor = true;
  try {
    await geoEditorControl.loadGeoJson(
      { type: "FeatureCollection", features: [] },
      SKETCHES_SOURCE_PATH,
    );
  } catch (error) {
    // Expected when Geoman is not initialized yet.
    warnUnlessGeomanNotReady("clearing the editor", error);
  } finally {
    restoringSketchesToEditor = false;
  }
}

/**
 * Apply the project's snapping tolerance to a live Geoman instance. Geoman's
 * snapping helper reads `options.settings.snapDistance` on every pointer move,
 * so a changed setting takes effect without re-creating the editor.
 *
 * @param geoman - The Geoman instance, or null when the editor is not mounted.
 * @param settings - The project's (possibly unnormalized) editor settings.
 */
export function applyGeomanSnapTolerance(
  geoman: Pick<Geoman, "options"> | null,
  settings: Parameters<typeof geoEditorSnapTolerancePx>[0],
): void {
  const gmSettings = geoman?.options?.settings;
  if (!gmSettings) return;
  gmSettings.snapDistance = geoEditorSnapTolerancePx(settings);
}

function bindSketchesStoreSync(): void {
  geoEditorStoreUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    if (!pluginActive) return;
    if (state.preferences.map.geoEditor !== previous.preferences.map.geoEditor) {
      applyGeomanSnapTolerance(geomanInstance, state.preferences.map.geoEditor);
      geoEditorControl?.setAttributeSchema(geoEditorAttributeSchema());
      if (!normalizeGeoEditorSettings(state.preferences.map.geoEditor).showAfterDraw) {
        geoEditorControl?.closeAttributeEditor();
      }
    }

    // During a geometry-edit session the editor holds the target layer's
    // features, not sketches. Skip the Sketches reconciliation entirely and
    // only watch the target: abort if it was removed, reflect display changes.
    if (editTargetLayerId) {
      const target = state.layers.find((layer) => layer.id === editTargetLayerId);
      if (!target) {
        abortGeometryEditSession();
        return;
      }
      const previousTarget = previous.layers.find((layer) => layer.id === editTargetLayerId);
      // If the user toggled the target layer back on while editing, re-hide it
      // so its stale normal rendering does not double-draw over Geoman.
      if (target.visible && previousTarget && !previousTarget.visible) {
        setEditTargetStoreVisible(editTargetLayerId, false);
      }
      // Any change to the layers array (this layer's visibility/opacity/style, or
      // another layer being added, removed, reordered, or toggled) re-runs
      // MapController.syncLayers, which reorders the map's style layers and can
      // push the editor's overlay below a layer stacked above the edited one
      // (issue #1015). Re-apply the edit display so the overlay returns to the
      // edited layer's slot in the stack.
      if (state.layers !== previous.layers) {
        scheduleApplySketchesMapDisplay();
      }
      return;
    }

    const sketches = findSketchesLayer(state.layers);
    const previousSketches = findSketchesLayer(previous.layers);
    if (sketches?.geojson !== previousSketches?.geojson) {
      geoEditorControl?.setAttributeSchema(geoEditorAttributeSchema());
    }

    if (previousSketches && !sketches) {
      sketchesLayerId = null;
      void clearSketchesFromEditor();
      return;
    }

    if (sketches && sketches.id !== sketchesLayerId && !pushingSketchesToStore) {
      sketchesLayerId = sketches.id;
      void restoreSketchesLayerToEditor();
      return;
    }

    if (
      sketches &&
      previousSketches &&
      sketches.id === previousSketches.id &&
      sketches.geojson !== previousSketches.geojson &&
      !restoringSketchesToEditor &&
      !pushingSketchesToStore
    ) {
      void restoreSketchesLayerToEditor();
      return;
    }

    if (
      sketches &&
      previousSketches &&
      sketches.id === previousSketches.id &&
      (sketches.visible !== previousSketches.visible ||
        sketches.opacity !== previousSketches.opacity ||
        sketches.style !== previousSketches.style)
    ) {
      scheduleApplySketchesMapDisplay();
    }
  });
}

function teardownSketchesStoreSync(): void {
  geoEditorStoreUnsubscribe?.();
  geoEditorStoreUnsubscribe = null;
}

function isGeoEditorInteractionMode(): boolean {
  if (!geoEditorControl) return false;
  const { activeDrawMode, activeEditMode } = geoEditorControl.getState();
  return activeDrawMode !== null || activeEditMode !== null;
}

// A draw or edit mode's clicks place or pick vertices; Identify must not also
// open a popup for the layer underneath (GeoLibre#3237).
registerMapClickClaim(isGeoEditorInteractionMode);

/**
 * The map layers a store GeoJSON layer is drawn with, under both 2D engines'
 * id schemes: MapLibre's `layer-<id>-*` and the Mapbox engine's
 * `geolibre-mapbox-<id>-geojson-*` (where the fill layer doubles as the
 * extrusion). Every consumer checks `getLayer` first, so the ids of the engine
 * that is not mounted are simply skipped.
 */
function sketchesMapLayerIds(layerId: string): string[] {
  return [
    `layer-${layerId}-fill`,
    `layer-${layerId}-extrusion`,
    `layer-${layerId}-line`,
    `layer-${layerId}-circle`,
    `layer-${layerId}-text`,
    mapboxFillLayerId(layerId),
    mapboxLineLayerId(layerId),
    `${mapboxSourceId(layerId)}-geojson-circle`,
    `${mapboxSourceId(layerId)}-geojson-labels`,
  ];
}

/**
 * GeoEditor selection and edit handles use Geoman layers for hit-testing.
 * While interacting, show Geoman and hide the Sketches store layer on the map only.
 * When idle, hide Geoman and show Sketches according to the user's layer-panel toggle.
 *
 * During a geometry-edit session the target layer is shown exclusively through
 * Geoman for the whole session: its normal rendering stays suppressed even when
 * idle, so the layer's edits are not also drawn by the (stale) store source.
 */
function applySketchesMapDisplay(): void {
  // During a geometry-edit session the target's normal rendering is hidden via
  // store visibility, so only Geoman needs to be shown here; toggling map-layer
  // visibility for the target is unnecessary and would race the layer sync.
  if (editTargetLayerId) {
    showGeomanDisplayLayers();
    positionGeoEditorOverlayLayers();
    scheduleShowGeomanDisplayLayersOnStyleData();
    return;
  }

  if (isGeoEditorInteractionMode()) {
    applyGeomanInteractionDisplay();
    positionGeoEditorOverlayLayers();
    scheduleShowGeomanDisplayLayersOnStyleData();
    setSketchesMapLayerSuppressed(!isMassingDrawDisplay());
    return;
  }

  hideGeomanDisplayLayers();
  setSketchesMapLayerSuppressed(false);
}

// Coalesce flags so a burst of store updates (e.g. an opacity slider dragged on
// any layer while a geometry-edit session is active, each of which re-runs
// MapController.syncLayers and can disturb the overlay ordering) collapses to a
// single apply per phase instead of one apply per update. The two phases are
// kept: a microtask pass and a macrotask pass, so the display is re-applied both
// before and after the layer sync that the same update triggers.
let applyMicrotaskPending = false;
let applyMacrotaskPending = false;

function scheduleApplySketchesMapDisplay(): void {
  if (!applyMicrotaskPending) {
    applyMicrotaskPending = true;
    queueMicrotask(() => {
      applyMicrotaskPending = false;
      applySketchesMapDisplay();
    });
  }
  if (!applyMacrotaskPending) {
    applyMacrotaskPending = true;
    window.setTimeout(() => {
      applyMacrotaskPending = false;
      applySketchesMapDisplay();
    }, 0);
  }
}

function scheduleShowGeomanDisplayLayersOnStyleData(): void {
  const map = getControlMap(appApi);
  if (!map || pendingStyleDataListener) return;

  pendingStyleDataListener = () => {
    pendingStyleDataListener = null;
    if (editTargetLayerId || isGeoEditorInteractionMode()) {
      applyGeomanInteractionDisplay();
      positionGeoEditorOverlayLayers();
    }
  };
  map.once("styledata", pendingStyleDataListener);
}

function setSketchesMapLayerSuppressed(suppress: boolean): void {
  const layer = activeEditableLayer(useAppStore.getState().layers);
  if (!layer) {
    sketchesMapLayerSuppressed = false;
    if (suppressedCesiumLayerId) {
      const cesiumScene = isCesiumHost(appApi) ? (appApi?.getCesiumScene?.() ?? null) : null;
      cesiumScene?.setLayerSuppressed?.(suppressedCesiumLayerId, false);
      suppressedCesiumLayerId = null;
    }
    return;
  }

  sketchesMapLayerSuppressed = suppress;
  setSketchesMapLayersVisibility(layer);
}

function setSketchesMapLayersVisibility(layer: GeoLibreLayer): void {
  const cesiumScene = isCesiumHost(appApi) ? (appApi?.getCesiumScene?.() ?? null) : null;
  if (cesiumScene?.setLayerSuppressed) {
    if (suppressedCesiumLayerId && suppressedCesiumLayerId !== layer.id) {
      cesiumScene.setLayerSuppressed(suppressedCesiumLayerId, false);
      suppressedCesiumLayerId = null;
    }
    cesiumScene.setLayerSuppressed(layer.id, sketchesMapLayerSuppressed);
    suppressedCesiumLayerId = sketchesMapLayerSuppressed ? layer.id : null;
    return;
  }

  const map = getControlMap(appApi);
  if (!map) return;

  const visibility = layer.visible && !sketchesMapLayerSuppressed ? "visible" : "none";

  for (const mapLayerId of sketchesMapLayerIds(layer.id)) {
    try {
      if (map.getLayer(mapLayerId)) {
        map.setLayoutProperty(mapLayerId, "visibility", visibility);
      }
    } catch {
      // Layer may not exist yet for this geometry profile.
    }
  }
}

function setGeomanDisplayLayersVisibility(
  visibility: "visible" | "none",
  matches: (layer: maplibregl.LayerSpecification) => boolean = isGeomanDisplayLayer,
): void {
  const map = getControlMap(appApi);
  if (!map) return;
  const sketchesLayer = activeEditableLayer(useAppStore.getState().layers);
  // In a session the target is intentionally store-hidden, so its `visible`
  // flag must not also hide the Geoman display layers that present the features
  // being edited.
  const effectiveVisibility =
    visibility === "visible" && !editTargetLayerId && sketchesLayer?.visible === false
      ? "none"
      : visibility;

  if (visibility === "visible" && sketchesLayer) {
    applyGeomanSketchesStyle(map, sketchesLayer);
  }

  const style = map.getStyle();
  if (!style?.layers) return;

  for (const layer of style.layers) {
    if (!matches(layer)) continue;
    try {
      map.setLayoutProperty(layer.id, "visibility", effectiveVisibility);
    } catch {
      // Layer may have been removed with the current style.
    }
  }
}

/**
 * Geoman's `gm_main-*` layers draw its committed features; every other `gm_*`
 * layer is a transient drawing aid (the in-progress rubber band, vertex, edge
 * and snap markers).
 */
export function isGeomanCommittedDisplayLayer(layer: maplibregl.LayerSpecification): boolean {
  if (!isGeomanDisplayLayer(layer)) return false;
  const source = "source" in layer && typeof layer.source === "string" ? layer.source : "";
  return layer.id.toLowerCase().startsWith("gm_main") || source.startsWith("gm_main");
}

/**
 * Whether the Sketches layer's auto-managed massing extrusion is what the user
 * should be seeing right now: a draw tool is armed — so the display would
 * otherwise fall back to Geoman's flat rendering for as long as the tool stays
 * armed for the next footprint — and the layer carries the extrusion this
 * plugin manages.
 *
 * Edit modes are excluded: their handles hit-test against Geoman's committed
 * layers, which this state hides.
 */
function isMassingDrawDisplay(): boolean {
  if (editTargetLayerId || !geoEditorControl) return false;
  const { activeDrawMode, activeEditMode } = geoEditorControl.getState();
  if (activeDrawMode === null || activeEditMode !== null) return false;
  const layer = activeEditableLayer(useAppStore.getState().layers);
  return (
    layer?.style.extrusionEnabled === true &&
    layer.style.extrusionHeightExpression === MASSING_HEIGHT_EXPRESSION
  );
}

/**
 * Show Geoman for an active interaction. While a massing extrusion is what the
 * user should see, Geoman's committed-feature layers stay hidden so the
 * extruded Sketches layer is not covered by a flat copy of itself, and the
 * transient aids stay visible so the next footprint still rubber-bands as it is
 * drawn — showing Sketches by hiding *all* of Geoman is what e8bd03bf had to
 * revert.
 */
function applyGeomanInteractionDisplay(): void {
  if (!isMassingDrawDisplay()) {
    showGeomanDisplayLayers();
    return;
  }
  setGeomanDisplayLayersVisibility("visible", (layer) => !isGeomanCommittedDisplayLayer(layer));
  setGeomanDisplayLayersVisibility("none", isGeomanCommittedDisplayLayer);
}

function hideGeomanDisplayLayers(): void {
  setGeomanDisplayLayersVisibility("none");
}

function showGeomanDisplayLayers(): void {
  setGeomanDisplayLayersVisibility("visible");
}

/**
 * The edited layer's own map layers, used as the z-anchor for the editor
 * overlay. Add-Vector-Layer layers carry their layer ids in
 * `metadata.nativeLayerIds`; plain geojson layers use the conventional
 * `layer-<id>-*` ids. Only ids that actually exist on the map are returned.
 */
function geoEditorTargetAnchorLayerIds(map: maplibregl.Map, layer: GeoLibreLayer): string[] {
  const nativeLayerIds = layer.metadata.nativeLayerIds;
  // Filter to strings first, then fall back: a non-empty `nativeLayerIds` that
  // holds only non-string entries must still fall back to the conventional ids.
  const stringIds = Array.isArray(nativeLayerIds)
    ? nativeLayerIds.filter((id): id is string => typeof id === "string")
    : [];
  const candidates = stringIds.length > 0 ? stringIds : sketchesMapLayerIds(layer.id);
  return candidates.filter((id) => map.getLayer(id));
}

/**
 * Move the editor's overlay layers (Geoman's `gm_*` display layers and the
 * GeoEditor selection layers) to sit immediately above the edited layer's own
 * (hidden) map layers, so the features being edited render at that layer's
 * position in the tree.
 *
 * `MapController.syncLayers` reorders the store's layers on every layers change
 * and has no knowledge of the overlay, so without this the overlay drifts below
 * any layer stacked above the edited one and the edit features disappear behind
 * it (issue #1015). Idempotent: `planGeoEditorOverlayOrder` returns `null` when
 * the overlay is already in place, so the `styledata` that `moveLayer` triggers
 * does not loop.
 */
function positionGeoEditorOverlayLayers(): void {
  const map = getControlMap(appApi);
  if (!map) return;
  const styleLayers = map.getStyle()?.layers;
  if (!styleLayers || styleLayers.length === 0) return;

  const target = activeEditableLayer(useAppStore.getState().layers);
  if (!target) return;
  const anchorIds = new Set(geoEditorTargetAnchorLayerIds(map, target));
  // Without the edited layer on the map there is no anchor; leave the overlay
  // where Geoman placed it (on top) rather than guessing a position.
  if (anchorIds.size === 0) return;

  const plan = planGeoEditorOverlayOrder(
    styleLayers.map((layer) => ({
      id: layer.id,
      isOverlay: isGeoEditorOverlayLayer(layer),
      isAnchor: anchorIds.has(layer.id),
    })),
  );
  if (!plan) return;

  // Moving each id before the same anchor preserves the overlay's draw order.
  for (const id of plan.overlayIds) {
    try {
      map.moveLayer(id, plan.beforeId);
    } catch {
      // A layer may have been removed by a concurrent style change.
    }
  }
}

function applyGeomanSketchesStyle(map: maplibregl.Map, sketchesLayer: GeoLibreLayer): void {
  const style = map.getStyle();
  if (!style?.layers) return;

  for (const layer of style.layers) {
    if (!isGeomanDisplayLayer(layer)) continue;
    for (const [property, value] of Object.entries(geomanDisplayLayerPaint(layer, sketchesLayer))) {
      setGeomanPaintProperty(map, layer.id, property, value);
    }
    if (!isGeomanTextMarkerLayer(layer)) continue;
    try {
      map.setLayoutProperty(
        layer.id,
        "text-size",
        Math.max(1, styleValue(sketchesLayer.style, "textSize")),
      );
      map.setPaintProperty(layer.id, "text-color", styleValue(sketchesLayer.style, "textColor"));
      map.setPaintProperty(
        layer.id,
        "text-halo-color",
        styleValue(sketchesLayer.style, "textHaloColor"),
      );
      map.setPaintProperty(
        layer.id,
        "text-halo-width",
        Math.max(0, styleValue(sketchesLayer.style, "textHaloWidth")),
      );
      map.setPaintProperty(layer.id, "text-opacity", sketchesLayer.opacity);
    } catch {
      // Geoman may rebuild its temporary layers while an interaction is active.
    }
  }
}

/** The fill opacity the store layer draws polygons with, layer opacity included. */
function geomanFillOpacity(style: GeoLibreLayer["style"], opacity: number): unknown {
  return scaleByOpacity(
    vectorFillOpacityValue(
      style,
      simpleStyleNumberValue(style, "fill-opacity", styleValue(style, "fillOpacity")),
    ),
    opacity,
  );
}

/**
 * The paint that makes one of Geoman's committed-feature layers draw the way
 * the store layer it stands in for does.
 *
 * While a draw or edit tool is active the store layer is hidden and Geoman
 * renders its features instead. Left alone, those fall back to Geoman's fixed
 * blue at the layer's full opacity, so a styled layer changes colour and a
 * translucent fill turns solid over the imagery being traced for as long as
 * the tool stays armed. The values match `fillPaint`, `linePaint` and
 * `circlePaint` in @geolibre/map (asserted by `geo-editor-plugin.test.ts`),
 * minus the blend-mode compositing keys and the fill hairline, which are not
 * Geoman's to carry.
 *
 * A dash or blur the style does not set is `null`, the value
 * `setPaintProperty` takes as a reset, so one an earlier style applied clears.
 *
 * @param type - The Geoman layer's type.
 * @param style - The store layer's style.
 * @param opacity - The store layer's opacity.
 * @returns The paint to apply, or `null` for a layer type left as Geoman draws it.
 */
export function geomanCommittedLayerPaint(
  type: string,
  style: GeoLibreLayer["style"],
  opacity: number,
): Record<string, unknown> | null {
  if (type === "fill") {
    return {
      "fill-color": vectorFillColorValue(style),
      "fill-opacity": geomanFillOpacity(style, opacity),
    };
  }
  if (type === "line") {
    const blur = strokeBlurValue(style);
    return {
      "line-color": vectorLineColorValue(style),
      "line-width": lineWidthValue(style),
      "line-opacity": scaleByOpacity(strokeOpacityPaintValue(style), opacity),
      "line-dasharray": strokeDashValue(style),
      "line-blur": blur > 0 ? blur : null,
    };
  }
  if (type === "circle") {
    return {
      "circle-color": vectorCircleColorValue(style),
      "circle-radius": circleRadiusValue(style),
      "circle-opacity": scaleByOpacity(
        vectorFillOpacityValue(
          style,
          simpleStyleNumberValue(style, "marker-opacity", styleValue(style, "fillOpacity")),
        ),
        opacity,
      ),
      "circle-stroke-color": vectorOutlineColorValue(style),
      "circle-stroke-width": vectorStrokeWidthValue(style, styleValue(style, "strokeWidth")),
      "circle-stroke-opacity": scaleByOpacity(strokeOpacityPaintValue(style), opacity),
    };
  }
  return null;
}

/**
 * The paint one Geoman display layer takes from the store layer it stands in
 * for.
 *
 * A committed-feature layer draws the way the store layer does
 * ({@link geomanCommittedLayerPaint}). Everything else is a transient drawing
 * aid (the in-progress `gm_temporary-*` geometry, vertex handles, snap guides)
 * that keeps Geoman's own colours so editing stays legible, and only fades
 * with the store layer's opacity. A fill among them also takes the style's
 * flat fill opacity: at the bare layer opacity a polygon being drawn would
 * cover what it is traced over. That is deliberate even for a low or zero fill
 * opacity, where the shape in progress shows as its outline alone, the way it
 * will once committed. The flat value is used, not the data-driven one, since
 * a shape in progress has none of the properties a rule or simplestyle
 * expression reads and would fall back to MapLibre's opaque default.
 *
 * @param layer - The Geoman style layer.
 * @param storeLayer - The Sketches layer, or the layer a session is editing.
 * @returns The paint properties to set on `layer`.
 */
export function geomanDisplayLayerPaint(
  layer: maplibregl.LayerSpecification,
  storeLayer: Pick<GeoLibreLayer, "style" | "opacity">,
): Record<string, unknown> {
  const { style, opacity } = storeLayer;
  if (isGeomanCommittedDisplayLayer(layer) && !layer.id.toLowerCase().includes("snap")) {
    const committed = geomanCommittedLayerPaint(layer.type, style, opacity);
    if (committed) return committed;
  }
  switch (layer.type) {
    case "circle":
      return { "circle-opacity": opacity, "circle-stroke-opacity": opacity };
    case "line":
      return { "line-opacity": opacity };
    case "fill":
      return { "fill-opacity": styleValue(style, "fillOpacity") * opacity };
    case "fill-extrusion":
      return { "fill-extrusion-opacity": opacity };
    case "symbol":
      return { "icon-opacity": opacity, "text-opacity": opacity };
    default:
      return {};
  }
}

/** See the cast inside `setGeomanPaintProperty`. */
interface DynamicPaintTarget {
  setPaintProperty(layerId: string, property: string, value: unknown): void;
}

function setGeomanPaintProperty(
  map: maplibregl.Map,
  layerId: string,
  property: string,
  value: unknown,
): void {
  try {
    // v6 types setPaintProperty as generic over `keyof AllPaintProperties`, and
    // these names are computed per layer type. Same rationale as
    // `dynamic-style-property.ts` in @geolibre/map, which this package cannot
    // import (plugins depends only on @geolibre/core).
    (map as unknown as DynamicPaintTarget).setPaintProperty(layerId, property, value);
  } catch {
    // Geoman layers are rebuilt often and may not support every paint property.
  }
}

/**
 * Every map layer that belongs to the editor overlay and must be kept above the
 * edited layer: Geoman's `gm_*` display layers plus the GeoEditor's own
 * selection layers. Used only for z-ordering, so it is broader than
 * `isGeomanDisplayLayer` (which drives show/hide of the Geoman layers).
 *
 * The `geo-editor` prefix matches the layers `maplibre-gl-geo-editor` adds for
 * its selection highlight (observed ids `geo-editor-selection-{fill,line,
 * circle}-layer` on the `geo-editor-selection-source` source). The library does
 * not export those ids, so this stays a prefix heuristic; if a future version
 * renames them the overlay would simply not be re-stacked (a safe degradation,
 * no error). The Geoman `gm_*` layers are matched by `isGeomanDisplayLayer`.
 */
function isGeoEditorOverlayLayer(layer: maplibregl.LayerSpecification): boolean {
  if (isGeomanDisplayLayer(layer)) return true;
  const id = layer.id.toLowerCase();
  if (id.startsWith("geo-editor")) return true;
  if (!("source" in layer)) return false;
  const source = layer.source;
  return typeof source === "string" && source.startsWith("geo-editor");
}

function isGeomanDisplayLayer(layer: maplibregl.LayerSpecification): boolean {
  const id = layer.id.toLowerCase();
  if (id.startsWith("gm_") || id.startsWith("gm-")) {
    return true;
  }
  if (!("source" in layer)) return false;
  const source = layer.source;
  return (
    typeof source === "string" &&
    (source.startsWith("gm_") || source.startsWith("gm-") || source.startsWith("geoman"))
  );
}

function isGeomanTextMarkerLayer(
  layer: maplibregl.LayerSpecification,
): layer is maplibregl.SymbolLayerSpecification {
  if (layer.type !== "symbol" || !isGeomanDisplayLayer(layer)) return false;
  return JSON.stringify(layer.layout?.["text-field"] ?? "").includes(GEOMAN_TEXT_PROPERTY);
}

provideGeoEditorRuntime({
  getGeometryEditTargetLayerId,
  getLastGeometryEditEnd,
  isGeoEditorUsingRightClick,
  subscribeGeometryEdit,
  getGeometryValidityReport,
  subscribeGeometryValidity,
  startLayerGeometryEdit,
  selectGeometryEditFeature,
  endLayerGeometryEdit,
  isGeoEditorAvailableForImport,
  addFeatureToGeoEditor,
  getGeoEditorFeatureCount,
  hasViewImportBaseline,
  loadViewFeaturesIntoEditor,
  buildEditorSaveCollection,
});
