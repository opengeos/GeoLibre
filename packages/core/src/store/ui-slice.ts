/**
 * UI-only state: which dialogs and panels are open, and the one-shot requests
 * they consume. Lives in the `ui` sub-state, which the undo history never
 * tracks (see `undo-history.ts`), so opening or closing a dialog never records
 * an undo step and undo/redo never toggles one.
 */
import type { Feature, Geometry } from "geojson";
import type { ProcessingRerunRequest } from "../types";
import type { SliceCreator } from "./types";

/** The feature a Find similar features search starts from. */
export interface SimilarFeaturesReference {
  layerId: string;
  /** The id the selection knows the feature by (see `featureSelectionId`). */
  featureId: string;
}

export type ConversionToolKind =
  | "vector-to-vector"
  | "vector-to-geoparquet"
  | "vector-to-flatgeobuf"
  | "vector-to-shapefile"
  | "vector-to-geopackage"
  | "csv-to-geoparquet"
  | "vector-to-pmtiles"
  | "raster-to-pmtiles"
  | "raster-to-cog";

/**
 * Identifiers of the vector processing tools. Kept in sync by hand with the
 * `id` fields of `VECTOR_TOOLS` in `@geolibre/processing` (`vector-tools.ts`);
 * deriving the type there would create a core -> processing circular import.
 */
export type VectorToolKind =
  | "buffer"
  | "centroids"
  | "convex-hull"
  | "dissolve"
  | "bounding-box"
  | "simplify"
  | "clip"
  | "intersection"
  | "difference"
  | "union"
  | "spatial-join"
  | "summarize-within"
  | "attribute-join"
  | "select-by-value"
  | "select-by-location"
  | "random-extract"
  | "reproject"
  | "explode"
  | "aggregate"
  | "smooth"
  | "extract-vertices"
  | "points-along-geometry"
  | "grid"
  | "voronoi"
  | "cell-sectors"
  | "dggs-grid"
  | "dggs-bin"
  | "dggs-compact"
  | "trajectory-speed"
  | "detect-stops"
  | "space-time-proximity"
  | "decode-polyline"
  | "encode-polyline"
  | "merge-layers"
  | "create-routes"
  | "locate-features-along-routes"
  | "dynamic-segmentation"
  | "check-validity"
  | "fix-geometries"
  | "check-topology-rules"
  | "fix-topology"
  | "fix-polygon-overlaps"
  | "fill-polygon-gaps";

/** Identifiers of the network-analysis tools (`NETWORK_TOOLS` ids). */
export type NetworkToolKind =
  | "isochrone"
  | "od-matrix"
  | "sequential-route"
  | "local-shortest-path"
  | "local-closest-facility"
  | "local-service-area";

/** Identifiers of the spatial-statistics tools (`STATISTICS_TOOLS` ids). */
export type StatisticsToolKind =
  | "global-morans-i"
  | "local-morans-i"
  | "getis-ord-gi"
  | "average-nearest-neighbor"
  | "kernel-density"
  | "emerging-hot-spot"
  | "composite-score"
  | "ols-regression"
  | "gwr"
  | "dbscan"
  | "hdbscan"
  | "kriging-diagnostics";

/**
 * Identifiers of the raster processing tools. Kept in sync by hand with the
 * `id` fields of `RASTER_TOOLS` in `@geolibre/processing` (`raster-tools.ts`);
 * deriving the type there would create a core -> processing circular import.
 */
export type RasterToolKind =
  | "hillshade"
  | "slope"
  | "aspect"
  | "reproject"
  | "resample"
  | "clip-extent"
  | "clip-mask"
  | "polygonize"
  | "contour"
  | "interpolate"
  | "zonal"
  | "raster-calc"
  | "spectral-index"
  | "reclassify"
  | "mosaic"
  | "focal"
  | "change-difference"
  | "ndvi-change"
  | "transition-matrix"
  | "sar-db"
  | "speckle-filter"
  | "sar-rgb"
  | "flood-map"
  | "cut-fill"
  | "building-shadows";

/** Unsaved cell text, keyed by feature id and field name. Kept only for this project session. */
export type AttributeTableDrafts = Record<string, Record<string, string>>;

/** A draft target: a GeoJSON feature, or an id-less row snapshot without geometry. */
export type AttributeTableDraftTarget = Feature<Geometry | null>;

/** Values and the original GeoJSON targets captured when each row is first edited. */
export interface AttributeTableDraftSession {
  values: AttributeTableDrafts;
  targets: Record<string, AttributeTableDraftTarget>;
}

export interface UiSlice {
  ui: {
    processingOpen: boolean;
    /**
     * Tool id to preselect when the Whitebox toolbox dialog opens, set when the
     * user picks a specific tool from the Processing menu's category submenus.
     * Consumed and cleared by ProcessingDialog. Null means "no preselection".
     */
    processingInitialTool: string | null;
    conversionOpen: ConversionToolKind | null;
    vectorToolOpen: VectorToolKind | null;
    networkToolOpen: NetworkToolKind | null;
    statisticsToolOpen: StatisticsToolKind | null;
    rasterToolOpen: RasterToolKind | null;
    changeDetectionOpen: boolean;
    embeddingAnalyticsOpen: boolean;
    segmentationOpen: boolean;
    objectDetectionOpen: boolean;
    segmentEverythingOpen: boolean;
    geocodeOpen: boolean;
    sqlWorkspaceOpen: boolean;
    loadEditorFeaturesOpen: boolean;
    // Store layer preselected in the "Load Features into Editor" dialog when it
    // is opened from a layer's context menu, or null when opened without a target.
    loadEditorFeaturesLayerId: string | null;
    /** Per-feature image export dialog visibility (GH #3456). */
    perFeatureExportOpen: boolean;
    /** Store layer preselected in the Per-Feature Image Export dialog, or null. */
    perFeatureExportLayerId: string | null;
    pythonConsoleOpen: boolean;
    notebookOpen: boolean;
    assistantOpen: boolean;
    attributeTableOpen: boolean;
    /** Drafts survive layer selection and panel remounts; Save/Cancel clears one layer. */
    attributeTableDrafts: Record<string, AttributeTableDraftSession>;
    /**
     * Pending "open the attribute table in edit mode" request for this layer,
     * written by Identify's Edit attributes action (#2932). The table consumes
     * and clears it. Null when idle.
     */
    attributeTableEditLayerId: string | null;
    /** Whether the Raster Attribute Table bottom panel is open (issue #1307). */
    rasterAttributeTableOpen: boolean;
    dashboardOpen: boolean;
    storymapPanelOpen: boolean;
    storymapPresenting: boolean;
    // True when the active presentation was launched from the editor, so exiting
    // it reopens the Story Map editor instead of dropping to the bare map
    // (#918). Auto-presented projects (opened for viewing) leave this false.
    storymapReturnToEditor: boolean;
    /**
     * Layer opacities the active story presentation has applied so far, keyed
     * by store layer id. Playback fades layers by writing MapLibre paint
     * properties directly (never the persisted `layers[].opacity`), so this is
     * how renderers outside MapLibre's paint model (deck.gl diagrams, 3D
     * Z-value geometry) and the on-map Legend follow a chapter's fades. Empty
     * while not presenting; never saved with the project.
     */
    storymapLayerOpacity: Record<string, number>;
    // Id of the chapter currently being composed on the live map. When set, the
    // Story Map dialog is hidden so the user can pan/zoom/tilt the real map and
    // save the resulting camera back into this chapter (issue #775).
    storymapComposingId: string | null;
    /** The Batch tools dialog (run one tool across many layers). */
    batchToolsOpen: boolean;
    /** Remote OGC API process execution and job controls. */
    ogcProcessesOpen: boolean;
    /** The Model Builder canvas panel (author a processing graph). */
    modelBuilderOpen: boolean;
    /** One-shot request for Model Builder to load a saved model. */
    modelBuilderRequestedModelId: string | null;
    /** Style Manager dialog visibility (issue #1294). */
    styleManagerOpen: boolean;
    /** Processing History panel visibility (#1292). */
    processingHistoryOpen: boolean;
    /**
     * Provider tools dialog: `null` closed, `""` open on the first tool, or a
     * `"<providerId>:<toolId>"` key to preselect a runtime-registered tool.
     */
    providerToolOpen: string | null;
    /** Select by Expression dialog visibility (#1314). */
    selectByExpressionOpen: boolean;
    // Layer preselected in the Select by Expression dialog when it is opened
    // from a layer's context menu, or null when opened without a target.
    // Deliberately not selectLayer(): that would clear the live selection the
    // dialog's add/remove/intersect modes need to combine with.
    selectByExpressionLayerId: string | null;
    /** Select by Location dialog visibility (#1314). */
    selectByLocationOpen: boolean;
    /** Same contract as `selectByExpressionLayerId`, for Select by Location. */
    selectByLocationLayerId: string | null;
    /** Find similar features panel visibility. */
    similarFeaturesOpen: boolean;
    /**
     * The feature the Find similar features panel compares the rest of its
     * layer with, or null while the panel waits for one. Named by id, so the
     * panel reads the feature's attributes as they are now.
     */
    similarFeaturesReference: SimilarFeaturesReference | null;
    /**
     * Pending "re-run from History" request. Written by the History panel just
     * before it opens the target processing dialog; consumed and cleared by
     * that dialog once it has pre-filled its parameter form. Null when idle.
     */
    processingRerun: ProcessingRerunRequest | null;
    zoomToSelectedFeature: boolean;
    /**
     * Whether the map labels each side of the selected polygons with its
     * length, on engines that can (`MapEngineCapabilities.edgeLengthLabels`).
     */
    showEdgeLengths: boolean;
    // Live-collaboration dialog visibility. Lifted into the store (rather than
    // local toolbar state) so the on-canvas session-status badge can reopen the
    // Collaborate dialog from outside the toolbar's component tree (#754).
    collaborateDialogOpen: boolean;
  };

  setProcessingOpen: (open: boolean) => void;
  setProcessingInitialTool: (toolId: string | null) => void;
  setConversionOpen: (kind: ConversionToolKind | null) => void;
  setVectorToolOpen: (kind: VectorToolKind | null) => void;
  setNetworkToolOpen: (kind: NetworkToolKind | null) => void;
  setStatisticsToolOpen: (kind: StatisticsToolKind | null) => void;
  setRasterToolOpen: (kind: RasterToolKind | null) => void;
  setChangeDetectionOpen: (open: boolean) => void;
  setEmbeddingAnalyticsOpen: (open: boolean) => void;
  setSegmentationOpen: (open: boolean) => void;
  setObjectDetectionOpen: (open: boolean) => void;
  setSegmentEverythingOpen: (open: boolean) => void;
  setGeocodeOpen: (open: boolean) => void;
  setSqlWorkspaceOpen: (open: boolean) => void;
  setLoadEditorFeaturesOpen: (open: boolean, layerId?: string | null) => void;
  /** Open/close the Per-Feature Image Export dialog, optionally preselecting a layer. */
  setPerFeatureExportOpen: (open: boolean, layerId?: string | null) => void;
  setPythonConsoleOpen: (open: boolean) => void;
  setNotebookOpen: (open: boolean) => void;
  setAssistantOpen: (open: boolean) => void;
  setAttributeTableOpen: (open: boolean) => void;
  /**
   * Replace a layer's unsaved attribute table drafts. The first edit of a row
   * snapshots its target from `sourceFeatures` (rows of a layer with no
   * `geojson`, such as a DuckDB query) or else from the layer's features.
   */
  setAttributeTableDrafts: (
    layerId: string,
    drafts: AttributeTableDrafts,
    sourceFeatures?: ReadonlyMap<string, AttributeTableDraftTarget>,
  ) => void;
  /**
   * Ask the attribute table to open in edit mode on `layerId` (opening the
   * table too), or clear a pending request with `null`.
   */
  requestAttributeTableEdit: (layerId: string | null) => void;
  setRasterAttributeTableOpen: (open: boolean) => void;
  setDashboardOpen: (open: boolean) => void;
  setStorymapPanelOpen: (open: boolean) => void;
  setStorymapPresenting: (presenting: boolean, returnToEditor?: boolean) => void;
  /**
   * Record the layer opacities a story chapter applied, merging into the
   * presentation's running map (see `ui.storymapLayerOpacity`).
   */
  setStorymapLayerOpacity: (changes: Record<string, number>) => void;
  setStorymapComposing: (chapterId: string | null) => void;
  setBatchToolsOpen: (open: boolean) => void;
  setOgcProcessesOpen: (open: boolean) => void;
  setModelBuilderOpen: (open: boolean) => void;
  setModelBuilderRequestedModelId: (id: string | null) => void;
  setProcessingHistoryOpen: (open: boolean) => void;
  setProviderToolOpen: (toolKey: string | null) => void;
  /** Open/close Select by Expression, optionally preselecting a target layer. */
  setSelectByExpressionOpen: (open: boolean, layerId?: string | null) => void;
  /** Open/close Select by Location, optionally preselecting a target layer. */
  setSelectByLocationOpen: (open: boolean, layerId?: string | null) => void;
  /**
   * Open/close Find similar features. Opening with a reference points the
   * panel at that feature, also when it is open already; closing forgets it.
   */
  setSimilarFeaturesOpen: (open: boolean, reference?: SimilarFeaturesReference | null) => void;
  setProcessingRerun: (request: ProcessingRerunRequest | null) => void;
  setCollaborateDialogOpen: (open: boolean) => void;
  setZoomToSelectedFeature: (enabled: boolean) => void;
  setShowEdgeLengths: (enabled: boolean) => void;
  setStyleManagerOpen: (open: boolean) => void;
}

export const createUiSlice: SliceCreator<UiSlice> = (set) => ({
  ui: {
    processingOpen: false,
    processingInitialTool: null,
    conversionOpen: null,
    vectorToolOpen: null,
    networkToolOpen: null,
    statisticsToolOpen: null,
    rasterToolOpen: null,
    changeDetectionOpen: false,
    embeddingAnalyticsOpen: false,
    segmentationOpen: false,
    objectDetectionOpen: false,
    segmentEverythingOpen: false,
    geocodeOpen: false,
    sqlWorkspaceOpen: false,
    loadEditorFeaturesOpen: false,
    loadEditorFeaturesLayerId: null,
    perFeatureExportOpen: false,
    perFeatureExportLayerId: null,
    pythonConsoleOpen: false,
    notebookOpen: false,
    assistantOpen: false,
    attributeTableOpen: false,
    attributeTableDrafts: {},
    attributeTableEditLayerId: null,
    rasterAttributeTableOpen: false,
    dashboardOpen: false,
    storymapPanelOpen: false,
    storymapPresenting: false,
    storymapReturnToEditor: false,
    storymapLayerOpacity: {},
    storymapComposingId: null,
    batchToolsOpen: false,
    ogcProcessesOpen: false,
    modelBuilderOpen: false,
    modelBuilderRequestedModelId: null,
    styleManagerOpen: false,
    processingHistoryOpen: false,
    providerToolOpen: null,
    selectByExpressionOpen: false,
    selectByExpressionLayerId: null,
    selectByLocationOpen: false,
    selectByLocationLayerId: null,
    similarFeaturesOpen: false,
    similarFeaturesReference: null,
    processingRerun: null,
    zoomToSelectedFeature: false,
    showEdgeLengths: false,
    collaborateDialogOpen: false,
  },

  setProcessingOpen: (open) => set((s) => ({ ui: { ...s.ui, processingOpen: open } })),
  setProcessingInitialTool: (toolId) =>
    set((s) => ({ ui: { ...s.ui, processingInitialTool: toolId } })),
  setConversionOpen: (kind) => set((s) => ({ ui: { ...s.ui, conversionOpen: kind } })),
  setVectorToolOpen: (kind) =>
    set((s) => ({
      ui: {
        ...s.ui,
        // Pre-DGGS projects / callers may still pass h3-grid / h3-bin-points.
        vectorToolOpen:
          (kind as string | null) === "h3-grid"
            ? "dggs-grid"
            : (kind as string | null) === "h3-bin-points"
              ? "dggs-bin"
              : kind,
      },
    })),
  setNetworkToolOpen: (kind) => set((s) => ({ ui: { ...s.ui, networkToolOpen: kind } })),
  setStatisticsToolOpen: (kind) => set((s) => ({ ui: { ...s.ui, statisticsToolOpen: kind } })),
  setRasterToolOpen: (kind) => set((s) => ({ ui: { ...s.ui, rasterToolOpen: kind } })),
  setChangeDetectionOpen: (open) => set((s) => ({ ui: { ...s.ui, changeDetectionOpen: open } })),
  setEmbeddingAnalyticsOpen: (open) =>
    set((s) => ({ ui: { ...s.ui, embeddingAnalyticsOpen: open } })),
  setSegmentationOpen: (open) => set((s) => ({ ui: { ...s.ui, segmentationOpen: open } })),
  setObjectDetectionOpen: (open) => set((s) => ({ ui: { ...s.ui, objectDetectionOpen: open } })),
  setSegmentEverythingOpen: (open) =>
    set((s) => ({ ui: { ...s.ui, segmentEverythingOpen: open } })),
  setGeocodeOpen: (open) => set((s) => ({ ui: { ...s.ui, geocodeOpen: open } })),
  setSqlWorkspaceOpen: (open) => set((s) => ({ ui: { ...s.ui, sqlWorkspaceOpen: open } })),
  setLoadEditorFeaturesOpen: (open, layerId) =>
    set((s) => ({
      ui: {
        ...s.ui,
        loadEditorFeaturesOpen: open,
        loadEditorFeaturesLayerId: open ? (layerId ?? null) : null,
      },
    })),
  setPerFeatureExportOpen: (open, layerId) =>
    set((s) => ({
      ui: {
        ...s.ui,
        perFeatureExportOpen: open,
        perFeatureExportLayerId: open ? (layerId ?? null) : null,
      },
    })),
  setPythonConsoleOpen: (open) => set((s) => ({ ui: { ...s.ui, pythonConsoleOpen: open } })),
  setNotebookOpen: (open) => set((s) => ({ ui: { ...s.ui, notebookOpen: open } })),
  setAssistantOpen: (open) => set((s) => ({ ui: { ...s.ui, assistantOpen: open } })),
  setAttributeTableOpen: (open) => set((s) => ({ ui: { ...s.ui, attributeTableOpen: open } })),
  setAttributeTableDrafts: (layerId, drafts, sourceFeatures) =>
    set((s) => {
      const layer = s.layers.find((candidate) => candidate.id === layerId);
      if (!layer) return s;
      const attributeTableDrafts = { ...s.ui.attributeTableDrafts };
      if (Object.values(drafts).some((row) => Object.keys(row).length > 0)) {
        const previousTargets = attributeTableDrafts[layerId]?.targets ?? {};
        let features: ReadonlyMap<string, AttributeTableDraftTarget> | undefined;
        const entries: [string, AttributeTableDraftTarget][] = [];
        let targetsChanged = false;
        for (const [featureId, row] of Object.entries(drafts)) {
          if (Object.keys(row).length === 0) continue;
          // The usual keystroke reuses the first target without scanning the
          // source. Own keys also allow IDs such as "constructor" or "toString".
          if (Object.hasOwn(previousTargets, featureId)) {
            entries.push([featureId, previousTargets[featureId]]);
            continue;
          }
          targetsChanged = true;
          features ??=
            sourceFeatures ??
            new Map(
              layer.geojson?.features.map((feature, index) => [
                String(feature.id ?? index),
                feature,
              ]),
            );
          const target = features.get(featureId);
          if (target) entries.push([featureId, target]);
        }
        // Preserve this reference while only cell text changes, so the table's
        // target-safety memo does not repeat feature comparisons on keystrokes.
        const targets =
          !targetsChanged && entries.length === Object.keys(previousTargets).length
            ? previousTargets
            : Object.fromEntries(entries);
        attributeTableDrafts[layerId] = { values: drafts, targets };
      } else {
        delete attributeTableDrafts[layerId];
      }
      return { ui: { ...s.ui, attributeTableDrafts } };
    }),
  requestAttributeTableEdit: (layerId) =>
    set((s) => ({
      ui: {
        ...s.ui,
        attributeTableEditLayerId: layerId,
        attributeTableOpen: layerId === null ? s.ui.attributeTableOpen : true,
      },
    })),
  setRasterAttributeTableOpen: (open) =>
    set((s) => ({ ui: { ...s.ui, rasterAttributeTableOpen: open } })),
  setDashboardOpen: (open) => set((s) => ({ ui: { ...s.ui, dashboardOpen: open } })),
  setStorymapPanelOpen: (open) =>
    set((s) => ({
      ui: {
        ...s.ui,
        storymapPanelOpen: open,
        // Opening the editor must leave compose mode, or the menu item could
        // re-open the dialog while the compose bar is still active over a
        // now-hidden map (#775). Closing (entering compose) leaves it as-is.
        ...(open ? { storymapComposingId: null } : {}),
      },
    })),
  setStorymapPresenting: (presenting, returnToEditor = false) =>
    set((s) => ({
      ui: {
        ...s.ui,
        storymapPresenting: presenting,
        // Track whether exiting should reopen the editor; only meaningful
        // while presenting, so it clears once the presentation ends (#918).
        storymapReturnToEditor: presenting ? returnToEditor : false,
        // A presentation starts from (and leaves behind) a clean slate; the
        // fades it applies are replayed from chapter 0 on the next run.
        storymapLayerOpacity: {},
      },
    })),
  setStorymapLayerOpacity: (changes) =>
    set((s) => {
      const next = { ...s.ui.storymapLayerOpacity };
      let changed = false;
      for (const [layerId, opacity] of Object.entries(changes)) {
        const clamped = Math.min(1, Math.max(0, opacity));
        if (next[layerId] === clamped) continue;
        next[layerId] = clamped;
        changed = true;
      }
      // Return the current state untouched when nothing moved: Zustand only
      // skips the listener broadcast for the same state reference, and a
      // chapter re-entering the same opacities would otherwise rebuild
      // every store subscriber's view.
      return changed ? { ui: { ...s.ui, storymapLayerOpacity: next } } : s;
    }),
  setStorymapComposing: (chapterId) =>
    set((s) => ({ ui: { ...s.ui, storymapComposingId: chapterId } })),
  setBatchToolsOpen: (open) => set((s) => ({ ui: { ...s.ui, batchToolsOpen: open } })),
  setOgcProcessesOpen: (open) => set((s) => ({ ui: { ...s.ui, ogcProcessesOpen: open } })),
  setModelBuilderOpen: (open) => set((s) => ({ ui: { ...s.ui, modelBuilderOpen: open } })),
  setModelBuilderRequestedModelId: (id) =>
    set((s) => ({ ui: { ...s.ui, modelBuilderRequestedModelId: id } })),
  setProcessingHistoryOpen: (open) =>
    set((s) => ({ ui: { ...s.ui, processingHistoryOpen: open } })),
  setProviderToolOpen: (toolKey) => set((s) => ({ ui: { ...s.ui, providerToolOpen: toolKey } })),
  setProcessingRerun: (request) => set((s) => ({ ui: { ...s.ui, processingRerun: request } })),
  setSelectByExpressionOpen: (open, layerId) =>
    set((s) => ({
      ui: {
        ...s.ui,
        selectByExpressionOpen: open,
        selectByExpressionLayerId: open ? (layerId ?? null) : null,
      },
    })),
  setSelectByLocationOpen: (open, layerId) =>
    set((s) => ({
      ui: {
        ...s.ui,
        selectByLocationOpen: open,
        selectByLocationLayerId: open ? (layerId ?? null) : null,
      },
    })),
  setSimilarFeaturesOpen: (open, reference) =>
    set((s) => ({
      ui: {
        ...s.ui,
        similarFeaturesOpen: open,
        similarFeaturesReference: open ? (reference ?? null) : null,
      },
    })),
  setCollaborateDialogOpen: (open) =>
    set((s) => ({ ui: { ...s.ui, collaborateDialogOpen: open } })),
  setZoomToSelectedFeature: (enabled) =>
    set((s) => ({ ui: { ...s.ui, zoomToSelectedFeature: enabled } })),
  setShowEdgeLengths: (enabled) => set((s) => ({ ui: { ...s.ui, showEdgeLengths: enabled } })),

  setStyleManagerOpen: (open) => set((s) => ({ ui: { ...s.ui, styleManagerOpen: open } })),
});
