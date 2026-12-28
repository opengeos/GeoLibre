/**
 * The map workspace: the primary camera, the basemap, project preferences, the
 * multi-map grid and its secondary panes, and which engine draws the primary
 * map. The basemap fields are tracked by undo history; the camera is not.
 */
import { v4 as uuidv4 } from "uuid";
import { createDefaultMapView, normalizeBlankBackgroundColor } from "../project";
import {
  DEFAULT_BASEMAP_LABEL_LANGUAGE,
  normalizeBasemapLabelLanguage,
} from "../basemap-label-language";
import { DEFAULT_ELLIPSOID_ID } from "../ellipsoids";
import type { PlanetaryBasemap } from "../ellipsoids";
import {
  gateRegionalBasemap,
  getRegionalBasemapByStyleUrl,
  type RegionalBasemapHold,
  type RegionalBasemapPolicy,
} from "../regional-basemaps";
import {
  DEFAULT_BASEMAP,
  DEFAULT_MAP_GRID_LAYOUT,
  DEFAULT_OVERVIEW_MAP_CONFIG,
  DEFAULT_PRIMARY_RENDERER,
  DEFAULT_PROJECT_PREFERENCES,
  MAX_MAP_GRID_DIM,
  MAX_SMALL_MULTIPLES,
  type LayerQuickFilter,
  type MapGridLayout,
  type MapRendererKind,
  type MapViewState,
  type OverviewMapConfig,
  type ProjectPreferences,
  type SecondaryLayerStyleOverride,
  type SecondaryMapView,
} from "../types";
import { compileQuickFilter } from "../quick-filters";
import {
  normalizeSecondaryLayerStyleOverride,
  normalizeSecondaryOverrideColor,
  normalizeSecondaryOverrideOpacity,
} from "../secondary-pane";
import type { AppState, SliceCreator } from "./types";
import { replaceHistoryBasemap, withoutHistory } from "./undo-history";

/** An explicit background choice replaces the active renderer's override. */
function preferencesForBasemap(state: AppState, ellipsoidId = state.preferences.map.ellipsoidId) {
  // Each engine keeps its own persisted basemap override, so this names them.
  /* eslint-disable local/no-renderer-kind-checks -- per-engine persisted basemap settings */
  const clearMapbox =
    state.primaryRenderer === "mapbox" && state.preferences.map.mapboxStyleUrl !== undefined;
  // Any Cesium or ArcGIS pane, not only a primary one: split panes pick the
  // renderer independently, and a pinned globe imagery or Esri style would
  // otherwise ignore the picker.
  const clearCesium =
    state.preferences.map.cesiumBasemap !== "project" &&
    (state.primaryRenderer === "cesium" ||
      state.secondaryMapViews.some((pane) => pane.viewKind === "cesium"));
  const clearArcgis =
    state.preferences.map.arcgisBasemap !== undefined &&
    (state.primaryRenderer === "arcgis" ||
      state.secondaryMapViews.some((pane) => pane.viewKind === "arcgis"));
  /* eslint-enable local/no-renderer-kind-checks */
  if (
    !clearMapbox &&
    !clearCesium &&
    !clearArcgis &&
    ellipsoidId === state.preferences.map.ellipsoidId
  )
    return state.preferences;
  return {
    ...state.preferences,
    map: {
      ...state.preferences.map,
      ...(clearMapbox ? { mapboxStyleUrl: undefined } : {}),
      ...(clearCesium ? { cesiumBasemap: "project" as const } : {}),
      ...(clearArcgis ? { arcgisBasemap: undefined } : {}),
      ellipsoidId,
    },
  };
}

/**
 * The basemap fields for a basemap the user (or code acting for them) picked.
 *
 * A deployment that disabled regional basemaps refuses them from every caller
 * (plugins, scripts, the assistant), not only the hidden picker. An explicit
 * pick is the user's own choice, so `"prompt"` never applies, and it supersedes
 * a pending prompt: answering Load afterwards must not replace it.
 *
 * Plugins, scripts and the assistant go through here too. They are code the
 * user installed or ran to act for them, like the picker, so they are trusted
 * the same way; only a project file (data someone else may have authored) is
 * gated by `"prompt"`.
 *
 * @param state - The current store state.
 * @param url - The requested basemap style URL.
 * @returns The `basemapStyleUrl` to apply, the updated hold and choice counter.
 */
function explicitBasemapChoice(
  state: AppState,
  url: string,
): Pick<
  AppState,
  "basemapStyleUrl" | "regionalBasemapHold" | "basemapChoiceGeneration" | "regionalBasemapAnswers"
> {
  const gated = gateRegionalBasemap(url, state.regionalBasemapPolicy, DEFAULT_BASEMAP, true);
  if (gated.held) {
    console.warn(`Regional basemaps are disabled by this deployment; ignoring "${url}".`);
  }
  // Picking a regional basemap answers the prompt for it too: a project (or an
  // embed host re-sending one) that names it later loads it without asking,
  // even when the user turned it down earlier in the session.
  const pickedRegional = !gated.held && getRegionalBasemapByStyleUrl(url) !== undefined;
  return {
    regionalBasemapAnswers: pickedRegional
      ? { ...state.regionalBasemapAnswers, [url]: true }
      : state.regionalBasemapAnswers,
    basemapStyleUrl: gated.styleUrl,
    regionalBasemapHold:
      state.regionalBasemapHold?.reason === "prompt" ? null : state.regionalBasemapHold,
    basemapChoiceGeneration: state.basemapChoiceGeneration + 1,
  };
}

/** True when two camera states have identical center/zoom/bearing/pitch. */
function sameCamera(a: MapViewState, b: MapViewState): boolean {
  return (
    a.center[0] === b.center[0] &&
    a.center[1] === b.center[1] &&
    a.zoom === b.zoom &&
    a.bearing === b.bearing &&
    a.pitch === b.pitch
  );
}

/** Clamp a requested grid row/column count into the supported [1, MAX] range. */
function clampGridDim(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.min(MAX_MAP_GRID_DIM, Math.floor(value)));
}

/**
 * Pick a grid that holds at least `total` panes within the supported
 * `MAX_MAP_GRID_DIM x MAX_MAP_GRID_DIM` bound, minimizing empty cells first and
 * then preferring a column count close to (and, on ties, no smaller than)
 * `preferredCols` so removing a pane keeps the layout's orientation. Used when
 * collapsing the grid after a pane is removed.
 *
 * Bounding both dimensions matters: a prime `total` (e.g. 5 panes left after
 * removing one from a 2x3 grid) has no gap-free factor pair inside the bound, so
 * the only gap-free options (1x5 / 5x1) would exceed `MAX_MAP_GRID_DIM`. In that
 * case we accept the smallest bounded grid with one empty trailing cell (2x3)
 * rather than returning an out-of-range dimension.
 */
function fitGrid(total: number, preferredCols: number): { rows: number; cols: number } {
  if (total <= 1) return { rows: 1, cols: 1 };
  let best: {
    rows: number;
    cols: number;
    empty: number;
    score: number;
  } | null = null;
  for (let rows = 1; rows <= MAX_MAP_GRID_DIM; rows++) {
    for (let cols = 1; cols <= MAX_MAP_GRID_DIM; cols++) {
      const capacity = rows * cols;
      if (capacity < total) continue;
      const empty = capacity - total;
      const score = Math.abs(cols - preferredCols);
      // Fewest empty cells wins; then the column count closest to
      // preferredCols; then, on a tie, the larger column count (favoring wider,
      // side-by-side layouts over tall ones).
      const better =
        best === null ||
        empty < best.empty ||
        (empty === best.empty &&
          (score < best.score || (score === best.score && cols > best.cols)));
      if (better) best = { rows, cols, empty, score };
    }
  }
  return best ? { rows: best.rows, cols: best.cols } : { rows: 1, cols: 1 };
}

/** The layout with a new size, noting the cells that `total` maps leave empty. */
function resizeGrid(
  layout: MapGridLayout,
  rows: number,
  cols: number,
  total = rows * cols,
): MapGridLayout {
  const { emptyCells: _previous, ...rest } = layout;
  const emptyCells = rows * cols - total;
  return { ...rest, rows, cols, ...(emptyCells > 0 ? { emptyCells } : {}) };
}

/**
 * A camera adjusted to small multiples in a grid of another size, so the maps
 * keep showing the same area. Only the longer side of the grid counts: every way
 * back to a single map then ends at the zoom it started from. (Not from a view
 * of the whole world: the zoom stops at 0 on the way out, so it ends closer in.)
 */
function viewForGrid(
  view: MapViewState,
  from: MapGridLayout,
  rows: number,
  cols: number,
): MapViewState {
  const shrink = Math.max(rows, cols) / Math.max(from.rows, from.cols);
  if (shrink === 1) return view;
  return { ...view, zoom: Math.max(0, view.zoom - Math.log2(shrink)) };
}

/** The cameras once a grid that may hold small multiples has another size. */
function viewsForGrid(
  { mapView, mapLayout, secondaryMapViews }: AppState,
  panes: SecondaryMapView[],
  rows: number,
  cols: number,
): Pick<AppState, "mapView" | "secondaryMapViews"> {
  // An ordinary split view keeps its zoom, as each of its maps is a map of its own.
  if (!secondaryMapViews.some((pane) => pane.layerFilters)) {
    return { mapView, secondaryMapViews: panes };
  }
  return {
    mapView: viewForGrid(mapView, mapLayout, rows, cols),
    secondaryMapViews: panes.map((pane) => ({
      ...pane,
      view: viewForGrid(pane.view, mapLayout, rows, cols),
    })),
  };
}

export interface MapViewSlice {
  mapView: MapViewState;
  basemapStyleUrl: string;
  basemapVisible: boolean;
  basemapOpacity: number;
  blankBackgroundColor: string | null;
  /** Basemap label language: `"auto"`, `"style"` or a BCP-47 tag. */
  basemapLabelLanguage: string;
  preferences: ProjectPreferences;
  /**
   * Multi-map grid layout (issue: split/grid view). A 1x1 grid is the normal
   * single-map workspace. `rows * cols` panes are shown; pane 0 is the primary
   * map driven by `mapView` / `basemap*`, panes 1.. are `secondaryMapViews`.
   */
  mapLayout: MapGridLayout;
  /**
   * Secondary map panes (everything past the primary pane). The store keeps one
   * entry per remaining cell of `mapLayout`, less its `emptyCells`.
   */
  secondaryMapViews: SecondaryMapView[];
  /** User-entered label for the primary pane (shown only in multi-map mode). */
  primaryMapLabel: string;
  /** Optional on-map overview / minimap state (issue #4139). */
  overviewMap: OverviewMapConfig;
  /**
   * Which engine draws the primary map area (issue #2217): the 2D MapLibre map
   * or the 3D Cesium globe. Both render the same store state, so switching
   * keeps the camera, basemap, layers, groups, visibility, and opacity — it
   * only changes what draws them. Independent of `mapLayout`: switching never
   * adds or removes panes.
   */
  primaryRenderer: MapRendererKind;

  setMapView: (view: Partial<MapViewState>, markDirty?: boolean) => void;
  /**
   * Resize the map grid. Clamps `rows`/`cols` into range and grows/shrinks
   * `secondaryMapViews` so it always holds `rows * cols - 1` panes; new panes
   * clone the primary map's current camera and basemap.
   */
  setMapGrid: (rows: number, cols: number) => void;
  /**
   * Show a layer as small multiples: the primary map keeps every feature, and
   * each filter gets a synchronized map of its own beside it. Replaces the
   * current split view, but a map that already shows one of the filters stays as
   * it is. The camera zooms out as the maps shrink, so the area in view stays the
   * same, and in again when the grid gets smaller or gives way to a single map.
   * Filters past {@link MAX_SMALL_MULTIPLES} are dropped.
   *
   * @param layerId - The layer to filter (no-op if unknown).
   * @param filters - One filter per map (no-op if empty).
   * @param portrait - The maps share a space that is taller than it is wide.
   */
  setSmallMultiples: (
    layerId: string,
    filters: readonly LayerQuickFilter[],
    portrait?: boolean,
  ) => void;
  /** Toggle synchronized camera across all panes. */
  setSyncView: (syncView: boolean) => void;
  /** Toggle locked layer visibility and styling across all split-view panes. */
  setSyncLayers: (syncLayers: boolean) => void;
  /** Patch one secondary pane's camera by id (no-op if the id is unknown). */
  setSecondaryMapView: (id: string, view: Partial<MapViewState>, markDirty?: boolean) => void;
  /**
   * Override a layer's visibility in one secondary pane (no-op if the pane id is
   * unknown). The override forces the layer visible/hidden in that pane only,
   * independent of the primary map's visibility.
   */
  setSecondaryLayerVisibility: (id: string, layerId: string, visible: boolean) => void;
  /**
   * Override a layer's opacity or color in one secondary pane, or pass `null`
   * to clear the style override for that layer.
   */
  setSecondaryLayerStyle: (
    id: string,
    layerId: string,
    patch: Partial<SecondaryLayerStyleOverride> | null,
  ) => void;
  /** Clear both visibility and style overrides for a single layer in one secondary pane. */
  clearSecondaryLayerOverride: (id: string, layerId: string) => void;
  /** Drop a layer's filters in one secondary pane, so the pane shows all of it again. */
  clearSecondaryLayerFilters: (id: string, layerId: string) => void;
  /** Reset one secondary pane's layer visibility and style overrides to mirror the primary map. */
  mirrorPrimaryLayersToPane: (id: string) => void;
  /** Reset all secondary panes' layer visibility and style overrides to mirror the primary map. */
  mirrorPrimaryLayersToAllPanes: () => void;
  /** Patch the on-map overview / minimap configuration. */
  setOverviewMap: (
    patch: Partial<OverviewMapConfig>,
    markDirty?: boolean,
    options?: { trustedBasemapChoice?: boolean },
  ) => void;
  /** Record a user's session consent decision for an overview regional basemap URL. */
  answerRegionalBasemapPrompt: (styleUrl: string, allow: boolean) => void;
  /** Set the primary pane's custom label. */
  setPrimaryMapLabel: (label: string) => void;
  /**
   * Switch the primary map area between the 2D map and the 3D globe (no-op if
   * unchanged). Touches nothing else in the store, so the shared camera, layer,
   * and basemap state carries straight across the swap.
   */
  setPrimaryRenderer: (renderer: MapRendererKind) => void;
  /** Set one secondary pane's custom label (no-op if the id is unknown). */
  setSecondaryMapLabel: (id: string, label: string) => void;
  /**
   * Switch one secondary pane between the 2D map and the 3D globe (no-op if the
   * id is unknown or the kind is unchanged).
   */
  setSecondaryViewKind: (id: string, viewKind: NonNullable<SecondaryMapView["viewKind"]>) => void;
  /** Remove one secondary pane and collapse the grid back toward 1x1. */
  removeSecondaryMapView: (id: string) => void;
  setBasemapStyleUrl: (url: string) => void;
  /**
   * Apply a planetary basemap and sync the project's ellipsoid to the body it
   * depicts, so measurements and the globe control use that body's radius. Used
   * by both the basemap picker and the Layers-panel planet switcher.
   */
  applyPlanetaryBasemap: (basemap: PlanetaryBasemap) => void;
  /**
   * Return to Earth: apply `styleUrl` (typically the Earth basemap that was
   * active before a planet was selected, e.g. Liberty) and reset the ellipsoid
   * to Earth. Used when a planet is deselected in the switcher.
   */
  restoreEarthBasemap: (styleUrl: string) => void;
  setBasemapVisible: (visible: boolean) => void;
  setBasemapOpacity: (opacity: number) => void;
  setBlankBackgroundColor: (color: string | null) => void;
  setBasemapLabelLanguage: (language: string) => void;
  setPreferences: (preferences: ProjectPreferences) => void;
  /**
   * How a regional basemap (served from mainland China) that a loaded project
   * names is treated; see {@link RegionalBasemapPolicy}. Not project data: the
   * app sets it once at startup from the deployment policy.
   */
  regionalBasemapPolicy: RegionalBasemapPolicy;
  /**
   * The regional basemap the last project load set aside in favour of the
   * default basemap, or null. The app shell renders a confirmation (or, when
   * blocked, a notice) from it. Not project data and not in undo history.
   */
  regionalBasemapHold: RegionalBasemapHold | null;
  /**
   * Bumped whenever the basemap changes because the user (or code acting for
   * them) chose it: a basemap setter, or Load on the regional prompt. Not
   * bumped by project loads, collaboration snapshots or undo. Lets observers
   * tell a chosen basemap from one that arrived with data, e.g. so a regional
   * basemap is only remembered for the next launch when it was chosen.
   */
  basemapChoiceGeneration: number;
  /**
   * The user's answer to the regional-basemap prompt this session, per
   * regional style URL (true for Load). A later load naming the same basemap
   * reuses it instead of asking again, so a host that re-sends its project
   * (the Jupyter widget on every Python-side change) does not re-prompt.
   * Session-only: never persisted or saved into a project.
   */
  regionalBasemapAnswers: Record<string, boolean>;
  /** Set the {@link regionalBasemapPolicy}. Switching to `"block"` drops a pending prompt. */
  setRegionalBasemapPolicy: (policy: RegionalBasemapPolicy) => void;
  /**
   * Answer the held regional basemap. With `load` true and the hold still
   * belonging to the open project, the regional basemap is applied without
   * marking the project dirty or recording an undo step (it is what the file
   * already says). Otherwise the default basemap stays. Either way the hold is
   * cleared. The answer is remembered for the session unless `remember` is
   * false (the dialog was dismissed rather than answered).
   */
  resolveRegionalBasemapHold: (load: boolean, options?: { remember?: boolean }) => void;
}

export const createMapViewSlice: SliceCreator<MapViewSlice> = (set, get) => ({
  mapView: createDefaultMapView(),
  basemapStyleUrl: DEFAULT_BASEMAP,
  basemapVisible: true,
  basemapOpacity: 1,
  blankBackgroundColor: null,
  basemapLabelLanguage: DEFAULT_BASEMAP_LABEL_LANGUAGE,
  preferences: DEFAULT_PROJECT_PREFERENCES,
  mapLayout: { ...DEFAULT_MAP_GRID_LAYOUT },
  secondaryMapViews: [],
  primaryMapLabel: "",
  overviewMap: { ...DEFAULT_OVERVIEW_MAP_CONFIG, layerIds: [] },
  primaryRenderer: DEFAULT_PRIMARY_RENDERER,
  regionalBasemapPolicy: "allow",
  regionalBasemapHold: null,
  basemapChoiceGeneration: 0,
  regionalBasemapAnswers: {},

  setMapView: (view, markDirty = false) =>
    set((s) => ({
      mapView: { ...s.mapView, ...view },
      isDirty: markDirty || s.isDirty,
    })),
  setMapGrid: (rows, cols) =>
    set((s) => {
      const clampedRows = clampGridDim(rows);
      const clampedCols = clampGridDim(cols);
      const desiredSecondary = clampedRows * clampedCols - 1;
      let secondaryMapViews = s.secondaryMapViews;
      if (desiredSecondary < secondaryMapViews.length) {
        secondaryMapViews = secondaryMapViews.slice(0, desiredSecondary);
      } else if (desiredSecondary > secondaryMapViews.length) {
        const additions: SecondaryMapView[] = [];
        for (let i = secondaryMapViews.length; i < desiredSecondary; i++) {
          // New panes start as a clone of the primary map's camera and (by
          // having no overrides) inherit its layer visibility, so the
          // comparison begins from the same view the user is looking at.
          additions.push({
            id: uuidv4(),
            view: { ...s.mapView },
            layerVisibility: {},
          });
        }
        secondaryMapViews = [...secondaryMapViews, ...additions];
      }
      return {
        ...viewsForGrid(s, secondaryMapViews, clampedRows, clampedCols),
        mapLayout: resizeGrid(s.mapLayout, clampedRows, clampedCols),
        isDirty: true,
      };
    }),
  setSmallMultiples: (layerId, filters, portrait = false) =>
    set((s) => {
      const shown = filters.slice(0, MAX_SMALL_MULTIPLES - 1);
      if (shown.length === 0 || !s.layers.some((layer) => layer.id === layerId)) return s;
      const total = shown.length + 1;
      // Up to three maps go side by side (or stacked); more form a block.
      const longSide = total <= 3 ? total : Math.ceil(Math.sqrt(total));
      const shortSide = Math.ceil(total / longSide);
      const [rows, cols] = portrait ? [longSide, shortSide] : [shortSide, longSide];
      const mapView = viewForGrid(s.mapView, s.mapLayout, rows, cols);

      const filterKey = (filter: LayerQuickFilter) => JSON.stringify(compileQuickFilter(filter));
      const reusable = new Map<string, SecondaryMapView>();
      for (const pane of s.secondaryMapViews) {
        const paneFilters = pane.layerFilters?.[layerId];
        if (paneFilters?.length === 1) reusable.set(filterKey(paneFilters[0]), pane);
      }
      return {
        mapView,
        // A label typed for an earlier comparison ("Before") does not fit the map
        // that shows everything.
        primaryMapLabel: s.secondaryMapViews.some((pane) => pane.layerFilters)
          ? s.primaryMapLabel
          : "",
        mapLayout: { ...resizeGrid(s.mapLayout, rows, cols, total), syncView: true },
        secondaryMapViews: shown.map((filter) => {
          const key = filterKey(filter);
          const pane = reusable.get(key);
          reusable.delete(key);
          // A kept map's own camera shows once the maps stop moving together.
          if (pane) return { ...pane, view: viewForGrid(pane.view, s.mapLayout, rows, cols) };
          return {
            id: uuidv4(),
            view: { ...mapView },
            layerVisibility: {},
            layerFilters: { [layerId]: [filter] },
          };
        }),
        isDirty: true,
      };
    }),
  setSyncView: (syncView) =>
    set((s) => ({
      mapLayout: { ...s.mapLayout, syncView },
      isDirty: true,
    })),
  setSyncLayers: (syncLayers) =>
    set((s) => {
      const normalized = Boolean(syncLayers);
      if (Boolean(s.mapLayout.syncLayers) === normalized) return s;
      const { syncLayers: _previous, ...rest } = s.mapLayout;
      return {
        mapLayout: normalized ? { ...rest, syncLayers: true } : rest,
        isDirty: true,
      };
    }),
  setSecondaryMapView: (id, view, markDirty = false) =>
    set((s) => {
      let changed = false;
      const secondaryMapViews = s.secondaryMapViews.map((pane) => {
        if (pane.id !== id) return pane;
        const merged = { ...pane.view, ...view };
        // Skip value-identical writes: a programmatic `applyView` (camera
        // sync, initial load) fires "moveend" too, so without this guard
        // each pane re-stores the same camera it was just given, churning a
        // new `secondaryMapViews` array and re-rendering every subscriber.
        if (sameCamera(pane.view, merged)) return pane;
        changed = true;
        return { ...pane, view: merged };
      });
      if (!changed) return s;
      return {
        secondaryMapViews,
        isDirty: markDirty || s.isDirty,
      };
    }),
  setSecondaryLayerVisibility: (id, layerId, visible) =>
    set((s) => {
      let changed = false;
      const secondaryMapViews = s.secondaryMapViews.map((pane) => {
        if (pane.id !== id) return pane;
        if (
          Object.hasOwn(pane.layerVisibility, layerId) &&
          pane.layerVisibility[layerId] === visible
        ) {
          return pane;
        }
        changed = true;
        return {
          ...pane,
          layerVisibility: { ...pane.layerVisibility, [layerId]: visible },
        };
      });
      if (!changed) return s;
      return { secondaryMapViews, isDirty: true };
    }),
  setSecondaryLayerStyle: (id, layerId, patch) =>
    set((s) => {
      let changed = false;
      const secondaryMapViews = s.secondaryMapViews.map((pane) => {
        if (pane.id !== id) return pane;
        const prevMap = pane.layerStyles ?? {};
        const prevEntry = Object.hasOwn(prevMap, layerId) ? prevMap[layerId] : undefined;
        if (patch === null) {
          if (!prevEntry) return pane;
          const nextMap = { ...prevMap };
          delete nextMap[layerId];
          changed = true;
          const nextStyles = Object.keys(nextMap).length > 0 ? nextMap : undefined;
          const { layerStyles: _drop, ...rest } = pane;
          return nextStyles ? { ...rest, layerStyles: nextStyles } : rest;
        }
        const merged: SecondaryLayerStyleOverride = { ...prevEntry };
        if ("opacity" in patch) {
          const opacity = normalizeSecondaryOverrideOpacity(patch.opacity);
          if (opacity === undefined) delete merged.opacity;
          else merged.opacity = opacity;
        }
        if ("fillColor" in patch) {
          const fillColor = normalizeSecondaryOverrideColor(patch.fillColor);
          if (fillColor === undefined) delete merged.fillColor;
          else merged.fillColor = fillColor;
        }
        if ("strokeColor" in patch) {
          const strokeColor = normalizeSecondaryOverrideColor(patch.strokeColor);
          if (strokeColor === undefined) delete merged.strokeColor;
          else merged.strokeColor = strokeColor;
        }
        const normalized = normalizeSecondaryLayerStyleOverride(merged);
        if (!normalized) {
          if (!prevEntry) return pane;
          const nextMap = { ...prevMap };
          delete nextMap[layerId];
          changed = true;
          const nextStyles = Object.keys(nextMap).length > 0 ? nextMap : undefined;
          const { layerStyles: _drop, ...rest } = pane;
          return nextStyles ? { ...rest, layerStyles: nextStyles } : rest;
        }
        if (
          prevEntry &&
          prevEntry.opacity === normalized.opacity &&
          prevEntry.fillColor === normalized.fillColor &&
          prevEntry.strokeColor === normalized.strokeColor
        ) {
          return pane;
        }
        changed = true;
        return {
          ...pane,
          layerStyles: { ...prevMap, [layerId]: normalized },
        };
      });
      if (!changed) return s;
      return { secondaryMapViews, isDirty: true };
    }),
  clearSecondaryLayerOverride: (id, layerId) =>
    set((s) => {
      let changed = false;
      const secondaryMapViews = s.secondaryMapViews.map((pane) => {
        if (pane.id !== id) return pane;
        const hasVis = Object.hasOwn(pane.layerVisibility, layerId);
        const hasStyle = Boolean(pane.layerStyles && Object.hasOwn(pane.layerStyles, layerId));
        if (!hasVis && !hasStyle) return pane;
        changed = true;
        const nextVis = { ...pane.layerVisibility };
        delete nextVis[layerId];
        const nextStyleMap = pane.layerStyles ? { ...pane.layerStyles } : undefined;
        if (nextStyleMap) delete nextStyleMap[layerId];
        const keptStyles =
          nextStyleMap && Object.keys(nextStyleMap).length > 0 ? nextStyleMap : undefined;
        const { layerStyles: _drop, ...rest } = pane;
        return keptStyles
          ? { ...rest, layerVisibility: nextVis, layerStyles: keptStyles }
          : { ...rest, layerVisibility: nextVis };
      });
      if (!changed) return s;
      return { secondaryMapViews, isDirty: true };
    }),
  clearSecondaryLayerFilters: (id, layerId) =>
    set((s) => {
      const pane = s.secondaryMapViews.find((candidate) => candidate.id === id);
      if (!pane?.layerFilters || !Object.hasOwn(pane.layerFilters, layerId)) return s;
      const { layerFilters, ...rest } = pane;
      const { [layerId]: _dropped, ...kept } = layerFilters;
      const next = Object.keys(kept).length > 0 ? { ...rest, layerFilters: kept } : rest;
      return {
        secondaryMapViews: s.secondaryMapViews.map((other) => (other === pane ? next : other)),
        isDirty: true,
      };
    }),
  mirrorPrimaryLayersToPane: (id) =>
    set((s) => {
      let changed = false;
      const secondaryMapViews = s.secondaryMapViews.map((pane) => {
        if (pane.id !== id) return pane;
        const hasVis = Object.keys(pane.layerVisibility).length > 0;
        const hasStyles = Boolean(pane.layerStyles && Object.keys(pane.layerStyles).length > 0);
        if (!hasVis && !hasStyles) return pane;
        changed = true;
        const { layerStyles: _drop, ...rest } = pane;
        return { ...rest, layerVisibility: {} };
      });
      if (!changed) return s;
      return { secondaryMapViews, isDirty: true };
    }),
  mirrorPrimaryLayersToAllPanes: () =>
    set((s) => {
      let changed = false;
      const secondaryMapViews = s.secondaryMapViews.map((pane) => {
        const hasVis = Object.keys(pane.layerVisibility).length > 0;
        const hasStyles = Boolean(pane.layerStyles && Object.keys(pane.layerStyles).length > 0);
        if (!hasVis && !hasStyles) return pane;
        changed = true;
        const { layerStyles: _drop, ...rest } = pane;
        return { ...rest, layerVisibility: {} };
      });
      if (!changed) return s;
      return { secondaryMapViews, isDirty: true };
    }),
  setOverviewMap: (patch, markDirty = true, options) =>
    set((s) => {
      let basemapStyleUrl =
        "basemapStyleUrl" in patch ? patch.basemapStyleUrl : s.overviewMap.basemapStyleUrl;
      let regionalBasemapAnswers = s.regionalBasemapAnswers;
      if ("basemapStyleUrl" in patch && basemapStyleUrl) {
        const trusted = options?.trustedBasemapChoice === true;
        // Always enforce the block policy; only record session consent when
        // the user explicitly picked the basemap in the UI (`trusted = true`)
        // so project `interaction.controls.minimap` or plugins cannot bypass
        // the `"prompt"` consent bar.
        const gated = gateRegionalBasemap(
          basemapStyleUrl,
          s.regionalBasemapPolicy,
          DEFAULT_BASEMAP,
          trusted,
        );
        if (gated.held === "blocked") {
          console.warn(
            `Regional basemaps are disabled by this deployment; ignoring overview basemap "${basemapStyleUrl}".`,
          );
          basemapStyleUrl = undefined;
        } else if (trusted && getRegionalBasemapByStyleUrl(basemapStyleUrl) !== undefined) {
          regionalBasemapAnswers = { ...s.regionalBasemapAnswers, [basemapStyleUrl]: true };
        }
      }
      const next: OverviewMapConfig = {
        ...s.overviewMap,
        ...patch,
        basemapStyleUrl,
        layerIds: patch.layerIds !== undefined ? [...patch.layerIds] : s.overviewMap.layerIds,
      };
      if (
        regionalBasemapAnswers === s.regionalBasemapAnswers &&
        next.visible === s.overviewMap.visible &&
        next.collapsed === s.overviewMap.collapsed &&
        next.position === s.overviewMap.position &&
        next.width === s.overviewMap.width &&
        next.height === s.overviewMap.height &&
        next.zoomOffset === s.overviewMap.zoomOffset &&
        next.datasetMode === s.overviewMap.datasetMode &&
        next.basemapStyleUrl === s.overviewMap.basemapStyleUrl &&
        next.layerIds.length === s.overviewMap.layerIds.length &&
        next.layerIds.every((id, index) => id === s.overviewMap.layerIds[index])
      ) {
        return s;
      }
      return { overviewMap: next, regionalBasemapAnswers, isDirty: markDirty || s.isDirty };
    }),
  answerRegionalBasemapPrompt: (styleUrl, allow) =>
    set((s) => {
      if (s.regionalBasemapPolicy === "block") return s;
      const regionalBasemapAnswers = { ...s.regionalBasemapAnswers, [styleUrl]: allow };
      if (allow) return { regionalBasemapAnswers };
      const clearedOverride = s.overviewMap.basemapStyleUrl === styleUrl;
      return {
        regionalBasemapAnswers,
        ...(clearedOverride
          ? {
              overviewMap: { ...s.overviewMap, basemapStyleUrl: undefined },
              isDirty: true,
            }
          : {}),
      };
    }),
  setPrimaryMapLabel: (label) => set({ primaryMapLabel: label, isDirty: true }),
  setPrimaryRenderer: (renderer) =>
    set((s) => (s.primaryRenderer === renderer ? s : { primaryRenderer: renderer, isDirty: true })),
  setSecondaryMapLabel: (id, label) =>
    set((s) => {
      let changed = false;
      const secondaryMapViews = s.secondaryMapViews.map((pane) => {
        if (pane.id !== id) return pane;
        changed = true;
        return { ...pane, label };
      });
      if (!changed) return s;
      return { secondaryMapViews, isDirty: true };
    }),
  setSecondaryViewKind: (id, viewKind) =>
    set((s) => {
      let changed = false;
      const secondaryMapViews = s.secondaryMapViews.map((pane) => {
        if (pane.id !== id) return pane;
        // Treat an absent viewKind as "maplibre" so switching a legacy pane
        // to maplibre is a no-op rather than a churned array.
        if ((pane.viewKind ?? "maplibre") === viewKind) return pane;
        changed = true;
        return { ...pane, viewKind };
      });
      if (!changed) return s;
      return { secondaryMapViews, isDirty: true };
    }),
  removeSecondaryMapView: (id) =>
    set((s) => {
      const secondaryMapViews = s.secondaryMapViews.filter((pane) => pane.id !== id);
      if (secondaryMapViews.length === s.secondaryMapViews.length) {
        return s;
      }
      // Collapse to a gap-free grid that fits the remaining panes, keeping
      // the layout's orientation as close as possible to the current one.
      const total = secondaryMapViews.length + 1;
      const { rows, cols } = fitGrid(total, s.mapLayout.cols);
      return {
        ...viewsForGrid(s, secondaryMapViews, rows, cols),
        mapLayout: resizeGrid(s.mapLayout, rows, cols, total),
        isDirty: true,
      };
    }),
  setBasemapStyleUrl: (url) =>
    set((state) => ({
      ...explicitBasemapChoice(state, url),
      preferences: preferencesForBasemap(state),
      isDirty: true,
    })),
  applyPlanetaryBasemap: (basemap) =>
    set((state) => ({
      ...explicitBasemapChoice(state, basemap.styleUrl),
      preferences: preferencesForBasemap(state, basemap.ellipsoidId),
      isDirty: true,
    })),
  restoreEarthBasemap: (styleUrl) =>
    set((state) => ({
      ...explicitBasemapChoice(state, styleUrl),
      preferences: preferencesForBasemap(state, DEFAULT_ELLIPSOID_ID),
      isDirty: true,
    })),
  setBasemapVisible: (visible) => set({ basemapVisible: visible, isDirty: true }),
  setBasemapOpacity: (opacity) => set({ basemapOpacity: opacity, isDirty: true }),
  setBlankBackgroundColor: (color) =>
    set({ blankBackgroundColor: normalizeBlankBackgroundColor(color), isDirty: true }),
  setBasemapLabelLanguage: (language) =>
    set({ basemapLabelLanguage: normalizeBasemapLabelLanguage(language), isDirty: true }),
  setPreferences: (preferences) => set({ preferences, isDirty: true }),
  setRegionalBasemapPolicy: (policy) => {
    const state = get();
    const hold =
      policy === "block" && state.regionalBasemapHold?.reason === "prompt"
        ? null
        : state.regionalBasemapHold;
    // Blocking while a regional basemap is on screen takes it down too, so the
    // map stops requesting its tiles. Not the user's edit: no undo step.
    if (policy === "block" && getRegionalBasemapByStyleUrl(state.basemapStyleUrl)) {
      withoutHistory(() =>
        set({
          regionalBasemapPolicy: policy,
          regionalBasemapHold: hold,
          basemapStyleUrl: DEFAULT_BASEMAP,
        }),
      );
      return;
    }
    set({ regionalBasemapPolicy: policy, regionalBasemapHold: hold });
  },
  resolveRegionalBasemapHold: (load, options = {}) => {
    const state = get();
    const hold = state.regionalBasemapHold;
    if (!hold) return;
    // Every project load replaces or clears the hold, so the hold read here is
    // always the one the latest load set. Not comparing `projectGeneration`
    // here: a collaboration snapshot bumps it without a load, and that must not
    // drop a pending answer.
    const answered = hold.reason === "prompt" && state.regionalBasemapPolicy !== "block";
    // Remember a real answer for the session, so the next load of the same
    // basemap does not ask again.
    const regionalBasemapAnswers =
      answered && options.remember !== false
        ? { ...state.regionalBasemapAnswers, [hold.styleUrl]: load }
        : state.regionalBasemapAnswers;
    const applies =
      load &&
      answered &&
      // Only replace the fallback the load put in. An explicit pick already
      // clears the hold; this also covers a direct setState.
      state.basemapStyleUrl === DEFAULT_BASEMAP;
    if (!applies) {
      set({ regionalBasemapHold: null, regionalBasemapAnswers });
      return;
    }
    withoutHistory(() =>
      set({
        basemapStyleUrl: hold.styleUrl,
        regionalBasemapHold: null,
        regionalBasemapAnswers,
        basemapChoiceGeneration: state.basemapChoiceGeneration + 1,
      }),
    );
    // Edits made while the prompt was open recorded the fallback in their undo
    // snapshots. No explicit basemap pick happened since the load (that would
    // have cleared the hold), so every such snapshot gets the accepted basemap,
    // and undoing one of those edits does not take it away again.
    replaceHistoryBasemap(DEFAULT_BASEMAP, hold.styleUrl);
  },
});
