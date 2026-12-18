import { useAppCapability, useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, Input, Label } from "@geolibre/ui";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eraser,
  FolderOpen,
  GripVertical,
  Layers,
  Loader2,
  Package,
  Scan,
  ShieldCheck,
  X,
} from "lucide-react";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { screenOverlayCovers, useExtentScreenOverlay } from "../../hooks/useExtentScreenOverlay";
import { useFloatingPanelGeometry } from "../../hooks/useFloatingPanelGeometry";
import { useMapCapabilities } from "../../hooks/useMapCapabilities";
import { confirmDiscardAttributeDrafts } from "../../lib/attribute-draft-guard";
import {
  coordsFromBbox,
  EMPTY_COORDS,
  isBboxInvalid,
  parseBbox,
  type CoordFields,
} from "../../lib/basemap-extract";
import { buildProjectSnapshot } from "../../lib/build-project-snapshot";
import { notify } from "../../lib/notify";
import {
  classifyProjectLayers,
  computeLayersExtent,
  estimateOfflinePackagePlan,
  formatAreaKm2,
  hasAntimeridianImageExtent,
  MAX_OFFLINE_PACKAGE_TILES,
  type OfflinePackagePlan,
} from "../../lib/offline-data-package-planner";
import { ensureOfflineDataPackageProtocol } from "../../lib/offline-data-package-protocol";
import {
  deleteOfflineDataPackage,
  getOfflineDataPackage,
  isOfflineDataPackageStorageAvailable,
  listOfflineDataPackages,
  subscribeOfflineDataPackages,
  type OfflineDataPackageSummary,
} from "../../lib/offline-data-package-store";
import {
  createOfflineDataPackage,
  OfflinePackageError,
  type CreateOfflineDataPackageResult,
  type OfflinePackageErrorCode,
  type OfflinePackageLayerFailure,
  type OfflinePackageProgress,
} from "../../lib/offline-data-packager";
import { formatBytes } from "../../lib/offline-regions";
import { readOfflinePackageCoverage } from "../../lib/offline-package-coverage";
import { confirmUnsavedProjectBeforeOpen } from "../../lib/unsaved-project-prompt";
import { MAX_OVERLAY_SPAN_DEG } from "./basemap-extract/basemap-extract-helpers";
import { OfflineDataPackageSavedList } from "./OfflineDataPackageSavedList";

export interface OfflineDataPackagePanelProps {
  open: boolean;
  onClose: () => void;
  mapControllerRef: RefObject<MapEngine | null>;
  mapReadyGeneration: number;
}

const PANEL_LIMITS = { defaultWidth: 380, margin: 12, minWidth: 300, minHeight: 300 };

function isAntimeridianCrossingExtent(extent: readonly [number, number, number, number]): boolean {
  return extent[0] < -180 || extent[2] > 180 || extent[0] >= extent[2];
}

function isZoomRangeInvalid(minStr: string, maxStr: string): boolean {
  if (minStr.trim() === "" || maxStr.trim() === "") return true;
  const min = Number(minStr);
  const max = Number(maxStr);
  return !Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 24 || min > max;
}

/**
 * Floating panel for packaging selected, supported project data layers and a
 * user-defined area into managed local storage for offline use (issue #4173).
 */
export function OfflineDataPackagePanel({
  open,
  onClose,
  mapControllerRef,
  mapReadyGeneration,
}: OfflineDataPackagePanelProps) {
  const { t, i18n } = useTranslation();
  const appLocale = i18n.resolvedLanguage || i18n.language || undefined;
  const tRef = useRef(t);
  tRef.current = t;
  const layers = useAppStore((s) => s.layers);
  const projectName = useAppStore((s) => s.projectName);
  const projectMetadata = useAppStore((s) => s.metadata);
  const mapCapabilities = useMapCapabilities(mapControllerRef);
  const loadProject = useAppStore((s) => s.loadProject);
  const deploymentCapabilities = useAppStore((s) => s.deploymentCapabilities);
  const exportDataCapability = useAppCapability("export:data");
  const canExportData = deploymentCapabilities.has("export:data") && exportDataCapability.granted;
  const activePackageId = useMemo(
    () => (open ? (readOfflinePackageCoverage(projectMetadata)?.packageId ?? null) : null),
    [open, projectMetadata],
  );

  const [activeTab, setActiveTab] = useState<"create" | "saved">("create");
  const [packageName, setPackageName] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [coords, setCoords] = useState<CoordFields>(EMPTY_COORDS);
  // Separate committed coordinates for expensive pre-download GeoJSON byte
  // estimation so dragging an extent box never runs JSON.stringify on every move.
  const [planCoords, setPlanCoords] = useState<CoordFields>(EMPTY_COORDS);
  const [drawing, setDrawing] = useState(false);
  const [minZoom, setMinZoom] = useState("0");
  const [maxZoom, setMaxZoom] = useState("12");
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<OfflinePackageProgress | null>(null);
  const [result, setResult] = useState<CreateOfflineDataPackageResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorFailures, setErrorFailures] = useState<OfflinePackageLayerFailure[]>([]);

  const [savedPackages, setSavedPackages] = useState<OfflineDataPackageSummary[]>([]);
  const [savedLoaded, setSavedLoaded] = useState(false);
  const [savedLoadError, setSavedLoadError] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const createRunIdRef = useRef(0);
  const openRunIdRef = useRef(0);
  const { pos, setPos, size, setSize, handleDragStart } = useFloatingPanelGeometry(
    panelRef,
    PANEL_LIMITS,
  );

  const classified = useMemo(
    () => (open ? classifyProjectLayers(layers) : { supported: [], unsupported: [] }),
    [open, layers],
  );
  const storageAvailable = isOfflineDataPackageStorageAvailable();

  const refreshSavedPackages = useCallback(async () => {
    try {
      const entries = await listOfflineDataPackages();
      setSavedPackages(entries);
      setSavedLoadError(null);
      setSavedLoaded(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSavedLoadError(message);
      setSavedLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshSavedPackages();
    return subscribeOfflineDataPackages(() => {
      void refreshSavedPackages();
    });
  }, [open, refreshSavedPackages]);

  const applyCoords = useCallback((next: CoordFields) => {
    setCoords(next);
    setPlanCoords(next);
  }, []);

  // Debounce typed coordinate edits into `planCoords` when not dragging so
  // typing does not re-filter/re-stringify vector layers on every keystroke.
  useEffect(() => {
    if (!open || drawing) return;
    if (
      coords.west === planCoords.west &&
      coords.south === planCoords.south &&
      coords.east === planCoords.east &&
      coords.north === planCoords.north
    ) {
      return;
    }
    const timer = setTimeout(() => {
      setPlanCoords(coords);
    }, 200);
    return () => clearTimeout(timer);
  }, [coords, drawing, open, planCoords]);

  // Reset transient state each time the panel opens or closes. Read `t` via
  // `tRef` so changing the UI language never aborts an active run or wipes form state.
  useEffect(() => {
    createRunIdRef.current += 1;
    openRunIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setDrawing(false);
    setRunning(false);
    setOpeningId(null);
    setProgress(null);
    setResult(null);
    setError(null);
    setErrorFailures([]);
    setPos(null);
    setSize(null);
    if (!open) {
      applyCoords(EMPTY_COORDS);
      return;
    }

    const state = useAppStore.getState();
    const initialClassified = classifyProjectLayers(state.layers);
    setActiveTab("create");
    const fallbackProjectName = tRef.current("offlineDataPackage.defaultProjectName");
    setPackageName(
      tRef.current("offlineDataPackage.defaultPackageName", {
        name: state.projectName || fallbackProjectName,
      }),
    );
    setSelectedIds(new Set(initialClassified.supported.map((entry) => entry.layer.id)));

    const engine = mapControllerRef.current;
    const view = engine?.readView();
    const baseZ = Math.max(0, Math.min(18, Math.floor(view?.zoom ?? 10)));
    setMinZoom(String(baseZ));
    setMaxZoom(String(Math.min(18, baseZ + 2)));

    const viewBounds = engine?.getViewBounds();
    const layersExtent = computeLayersExtent(initialClassified.supported.map((e) => e.layer));
    if (
      viewBounds &&
      !isAntimeridianCrossingExtent(viewBounds) &&
      viewBounds[2] - viewBounds[0] <= 170
    ) {
      applyCoords(coordsFromBbox(viewBounds));
    } else if (layersExtent) {
      applyCoords(coordsFromBbox(layersExtent));
    } else if (viewBounds && !isAntimeridianCrossingExtent(viewBounds)) {
      applyCoords(coordsFromBbox(viewBounds));
    } else {
      applyCoords(EMPTY_COORDS);
    }
  }, [open, mapControllerRef, setPos, setSize, applyCoords]);

  useEffect(
    () => () => {
      createRunIdRef.current += 1;
      openRunIdRef.current += 1;
      abortRef.current?.abort();
    },
    [],
  );

  // Keep selectedIds pruned to existing supported layers as the project edits.
  const effectiveSelectedIds = useMemo(() => {
    const valid = new Set(classified.supported.map((e) => e.layer.id));
    const next = new Set<string>();
    for (const id of selectedIds) {
      if (valid.has(id)) next.add(id);
    }
    return next;
  }, [classified.supported, selectedIds]);

  const selectedSupportedLayers = useMemo(
    () => classified.supported.filter((entry) => effectiveSelectedIds.has(entry.layer.id)),
    [classified.supported, effectiveSelectedIds],
  );
  const selectedHasTileLayers = useMemo(
    () =>
      selectedSupportedLayers.some(
        (entry) => entry.kind === "raster-tiles" || entry.kind === "vector-tiles",
      ),
    [selectedSupportedLayers],
  );
  const selectedLayersExtent = useMemo(
    () => (open ? computeLayersExtent(selectedSupportedLayers.map((e) => e.layer)) : null),
    [open, selectedSupportedLayers],
  );
  const selectedLayersCrossAntimeridian = useMemo(
    () => (open ? hasAntimeridianImageExtent(selectedSupportedLayers.map((e) => e.layer)) : false),
    [open, selectedSupportedLayers],
  );

  const bbox = useMemo(() => parseBbox(coords), [coords]);
  const planBbox = useMemo(() => parseBbox(planCoords), [planCoords]);
  const bboxInvalid = isBboxInvalid(coords);
  const zoomInvalid = selectedHasTileLayers && isZoomRangeInvalid(minZoom, maxZoom);

  const plan: OfflinePackagePlan | null = useMemo(() => {
    if (!open || !planBbox || effectiveSelectedIds.size === 0 || zoomInvalid) return null;
    return estimateOfflinePackagePlan({
      layers,
      classified,
      selectedLayerIds: effectiveSelectedIds,
      bbox: planBbox,
      minZoom: selectedHasTileLayers ? Number(minZoom) : 0,
      maxZoom: selectedHasTileLayers ? Number(maxZoom) : 0,
    });
  }, [
    open,
    planBbox,
    effectiveSelectedIds,
    layers,
    classified,
    maxZoom,
    minZoom,
    selectedHasTileLayers,
    zoomInvalid,
  ]);

  const estimateByLayerId = useMemo(() => {
    const map = new Map<string, OfflinePackagePlan["selectedLayers"][number]>();
    if (!plan) return map;
    for (const item of plan.selectedLayers) map.set(item.layerId, item);
    return map;
  }, [plan]);

  // Draw extent overlay on the map while the Create tab is active.
  const previewBbox = open && activeTab === "create" ? bbox : null;
  const screenPoints = useExtentScreenOverlay(
    mapControllerRef,
    previewBbox,
    open && activeTab === "create",
    mapReadyGeneration,
    { maxSpanDeg: MAX_OVERLAY_SPAN_DEG },
  );

  useEffect(() => {
    if (!open || activeTab !== "create" || !drawing) return;
    const engine = mapControllerRef.current;
    if (!engine) {
      setDrawing(false);
      return;
    }
    let latestDrawn: CoordFields | null = null;
    let rejectedAntimeridian = false;
    const commitDrawn = () => {
      if (latestDrawn) {
        setPlanCoords(latestDrawn);
        latestDrawn = null;
      }
    };
    const dispose = engine.drawExtent({
      onChange: (extent) => {
        if (isAntimeridianCrossingExtent(extent)) {
          rejectedAntimeridian = true;
          latestDrawn = null;
          setError(tRef.current("offlineDataPackage.errors.antimeridianUnsupported"));
          setErrorFailures([]);
          return;
        }
        rejectedAntimeridian = false;
        const next = coordsFromBbox(extent);
        latestDrawn = next;
        setCoords(next);
        setError(null);
        setErrorFailures([]);
      },
      onDone: () => {
        if (rejectedAntimeridian) {
          setError(tRef.current("offlineDataPackage.errors.antimeridianUnsupported"));
          setErrorFailures([]);
        } else {
          commitDrawn();
        }
        setDrawing(false);
      },
      onCancel: () => {
        commitDrawn();
        setDrawing(false);
      },
    });
    return () => {
      commitDrawn();
      dispose();
    };
  }, [activeTab, drawing, mapControllerRef, mapReadyGeneration, open]);

  useEffect(() => {
    const engine = mapControllerRef.current;
    if (!open || activeTab !== "create" || !bbox || !engine) return;
    if (screenOverlayCovers(engine, open, bbox, MAX_OVERLAY_SPAN_DEG)) return;
    return engine.showExtent(bbox);
  }, [activeTab, bbox, mapControllerRef, mapReadyGeneration, open]);

  const toggleLayer = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setResult(null);
    setError(null);
    setErrorFailures([]);
  }, []);

  const handleUseView = useCallback(() => {
    const bounds = mapControllerRef.current?.getViewBounds();
    if (bounds) {
      if (isAntimeridianCrossingExtent(bounds)) {
        setError(t("offlineDataPackage.errors.antimeridianUnsupported"));
        setErrorFailures([]);
        return;
      }
      applyCoords(coordsFromBbox(bounds));
      setError(null);
      setErrorFailures([]);
    }
  }, [applyCoords, mapControllerRef, t]);

  const handleUseLayersExtent = useCallback(() => {
    if (selectedLayersExtent) {
      applyCoords(coordsFromBbox(selectedLayersExtent));
      setError(null);
      setErrorFailures([]);
      return;
    }
    if (selectedLayersCrossAntimeridian) {
      setError(t("offlineDataPackage.errors.antimeridianUnsupported"));
      setErrorFailures([]);
    }
  }, [applyCoords, selectedLayersCrossAntimeridian, selectedLayersExtent, t]);

  const translatePackageErrorCode = useCallback(
    (code: OfflinePackageErrorCode, params?: Record<string, string | number>): string =>
      t(`offlineDataPackage.errors.${code}`, params as Record<string, unknown>),
    [t],
  );

  const formatFailureMessage = useCallback(
    (failure: OfflinePackageLayerFailure): string =>
      failure.code ? translatePackageErrorCode(failure.code) : failure.message,
    [translatePackageErrorCode],
  );

  const handleCreatePackage = useCallback(async () => {
    if (!canExportData || drawing || !bbox || !plan || running || openingId !== null) return;
    if (plan.warnings.includes("exceedsTileCap")) return;
    // Invalidate any pending saved-package open so an earlier open cannot
    // resolve later and replace the workspace or cancel this download.
    openRunIdRef.current += 1;
    setOpeningId(null);
    const runId = ++createRunIdRef.current;
    setRunning(true);
    setError(null);
    setErrorFailures([]);
    setResult(null);
    setDrawing(false);

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const liveLayers = useAppStore.getState().layers;
      const rawSnapshot = buildProjectSnapshot(mapControllerRef, { layers: liveLayers });
      const liveById = new Map(liveLayers.map((layer) => [layer.id, layer]));
      const snapshot = {
        ...rawSnapshot,
        layers: rawSnapshot.layers.map((layer) => {
          const live = liveById.get(layer.id);
          if (!live) return layer;
          const restoredGeojson = layer.geojson ?? live.geojson;
          const restoredGeoarrow = layer.geoarrow ?? live.geoarrow;
          const restoredDatasetId = layer.datasetId ?? live.datasetId;
          if (
            restoredGeojson === layer.geojson &&
            restoredGeoarrow === layer.geoarrow &&
            restoredDatasetId === layer.datasetId
          ) {
            return layer;
          }
          return {
            ...layer,
            ...(restoredGeojson !== undefined ? { geojson: restoredGeojson } : {}),
            ...(restoredGeoarrow !== undefined ? { geoarrow: restoredGeoarrow } : {}),
            ...(restoredDatasetId !== undefined ? { datasetId: restoredDatasetId } : {}),
          };
        }),
      };
      const fallbackProjectName = t("offlineDataPackage.defaultProjectName");
      const defaultPackageName = t("offlineDataPackage.defaultPackageName", {
        name: projectName || fallbackProjectName,
      });
      const created = await createOfflineDataPackage({
        project: snapshot,
        defaultProjectName: fallbackProjectName,
        defaultPackageName,
        packageName: packageName.trim() || defaultPackageName,
        selectedLayerIds: [...effectiveSelectedIds],
        bbox,
        minZoom: selectedHasTileLayers ? Number(minZoom) : 0,
        maxZoom: selectedHasTileLayers ? Number(maxZoom) : 0,
        signal: controller.signal,
        onProgress: (next) => {
          if (createRunIdRef.current === runId) setProgress(next);
        },
      });
      if (createRunIdRef.current !== runId) return;
      setResult(created);
      if (abortRef.current === controller) abortRef.current = null;
      setRunning(false);
      setProgress(null);
      void refreshSavedPackages();
    } catch (err) {
      if (createRunIdRef.current !== runId) return;
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        setError(t("offlineDataPackage.cancelled"));
        setErrorFailures([]);
      } else if (err instanceof OfflinePackageError) {
        setError(translatePackageErrorCode(err.code, err.params));
        setErrorFailures(err.failedLayers ? [...err.failedLayers] : []);
      } else {
        setError(err instanceof Error ? err.message : String(err));
        setErrorFailures([]);
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (createRunIdRef.current === runId) {
        setRunning(false);
        setProgress(null);
      }
    }
  }, [
    bbox,
    canExportData,
    drawing,
    effectiveSelectedIds,
    mapControllerRef,
    maxZoom,
    minZoom,
    openingId,
    packageName,
    plan,
    projectName,
    refreshSavedPackages,
    running,
    selectedHasTileLayers,
    t,
    translatePackageErrorCode,
  ]);

  const handleOpenSavedPackage = useCallback(
    async (entry: OfflineDataPackageSummary) => {
      if (running) return;
      const openRunId = ++openRunIdRef.current;
      const startGeneration = useAppStore.getState().projectGeneration;
      setOpeningId(entry.id);
      setError(null);
      setErrorFailures([]);
      try {
        const stored = await getOfflineDataPackage(entry.id);
        if (openRunIdRef.current !== openRunId) return;
        if (!stored) {
          throw new Error(t("offlineDataPackage.errors.packageNotFound"));
        }
        let verified = stored;
        while (true) {
          if (!(await confirmUnsavedProjectBeforeOpen())) return;
          if (openRunIdRef.current !== openRunId) return;
          if (useAppStore.getState().projectGeneration !== startGeneration) return;
          // Detect any project edit made while the final IndexedDB verification
          // read is in flight (including edits like renaming that mark the
          // project dirty without advancing projectGeneration).
          let editedDuringRead = false;
          const unsubscribe = useAppStore.subscribe((next, prev) => {
            if (
              next.isDirty &&
              (next.isDirty !== prev.isDirty ||
                next.projectName !== prev.projectName ||
                next.layers !== prev.layers ||
                next.layerGroups !== prev.layerGroups ||
                next.metadata !== prev.metadata ||
                next.basemapStyleUrl !== prev.basemapStyleUrl ||
                next.printLayout !== prev.printLayout ||
                next.projectPlugins !== prev.projectPlugins ||
                next.bookmarks !== prev.bookmarks ||
                next.storymap !== prev.storymap ||
                next.overviewMap !== prev.overviewMap)
            ) {
              editedDuringRead = true;
            }
          });
          try {
            // Re-verify the package still exists after async confirmation prompts
            // so cross-tab deletion during the prompt cannot open missing tile data.
            const nextVerified = await getOfflineDataPackage(entry.id);
            if (openRunIdRef.current !== openRunId) return;
            if (useAppStore.getState().projectGeneration !== startGeneration) return;
            if (!nextVerified) {
              throw new Error(t("offlineDataPackage.errors.packageNotFound"));
            }
            verified = nextVerified;
          } finally {
            unsubscribe();
          }
          if (!editedDuringRead) break;
        }
        // Check attribute table drafts immediately before replacing the project,
        // after all async reads have completed so edits during the read are guarded.
        if (!confirmDiscardAttributeDrafts()) return;
        if (openRunIdRef.current !== openRunId) return;
        ensureOfflineDataPackageProtocol();
        loadProject(verified.project, null, { rememberRecent: false });
        mapControllerRef.current?.fitBounds(verified.summary.bbox);
        notify.success(t("offlineDataPackage.openedToast", { name: verified.summary.name }));
        onClose();
      } catch (err) {
        if (openRunIdRef.current !== openRunId) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(t("offlineDataPackage.openError", { message }));
      } finally {
        if (openRunIdRef.current === openRunId) setOpeningId(null);
      }
    },
    [loadProject, mapControllerRef, onClose, running, t],
  );

  const handleDeleteSavedPackage = useCallback(
    async (entry: OfflineDataPackageSummary) => {
      setDeletingId(entry.id);
      setError(null);
      try {
        await deleteOfflineDataPackage(entry.id);
        await refreshSavedPackages();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(t("offlineDataPackage.deleteError", { message }));
      } finally {
        setDeletingId(null);
      }
    },
    [refreshSavedPackages, t],
  );

  const handleRequestClose = useCallback(() => {
    if (running && !window.confirm(t("offlineDataPackage.confirmCancelOnClose"))) {
      return;
    }
    onClose();
  }, [onClose, running, t]);

  if (!open) return null;

  const coordsCommitted =
    coords.west === planCoords.west &&
    coords.south === planCoords.south &&
    coords.east === planCoords.east &&
    coords.north === planCoords.north;

  const canCreate =
    canExportData &&
    storageAvailable &&
    !running &&
    !drawing &&
    openingId === null &&
    coordsCommitted &&
    bbox !== null &&
    !zoomInvalid &&
    effectiveSelectedIds.size > 0 &&
    plan !== null &&
    !plan.warnings.includes("exceedsTileCap");

  const progressText = progress
    ? progress.phase === "preparing"
      ? t("offlineDataPackage.progressPreparing", { layer: progress.currentLayerName })
      : progress.phase === "saving"
        ? t("offlineDataPackage.progressSaving")
        : progress.totalTiles > 0
          ? t("offlineDataPackage.progressPackagingTiles", {
              layer: progress.currentLayerName,
              tilesDone: progress.completedTiles,
              tilesTotal: progress.totalTiles,
            })
          : t("offlineDataPackage.progressPackaging", {
              layer: progress.currentLayerName,
              completed: progress.completedLayers,
              total: progress.totalLayers,
            })
    : "";

  const progressPct = progress
    ? progress.totalTiles > 0
      ? Math.round((progress.completedTiles / Math.max(1, progress.totalTiles)) * 100)
      : Math.round((progress.completedLayers / Math.max(1, progress.totalLayers)) * 100)
    : 0;

  return (
    <>
      {screenPoints ? (
        <svg className="pointer-events-none absolute inset-0 z-10 h-full w-full" aria-hidden="true">
          <polygon
            points={screenPoints.map((p) => `${p.x},${p.y}`).join(" ")}
            fill="rgba(37, 99, 235, 0.12)"
            stroke="rgba(37, 99, 235, 0.85)"
            strokeWidth={2}
            strokeDasharray="6 4"
          />
        </svg>
      ) : null}

      <div
        ref={panelRef}
        role="dialog"
        aria-label={t("offlineDataPackage.title")}
        data-testid="offline-data-package-panel"
        style={{
          ...(pos ? { left: pos.x, top: pos.y } : { insetInlineStart: 12, top: 12 }),
          width: `min(${size?.w ?? PANEL_LIMITS.defaultWidth}px, calc(100% - ${PANEL_LIMITS.margin * 2}px))`,
          ...(size?.h ? { height: size.h } : {}),
        }}
        className="absolute z-20 flex max-h-[calc(100%-24px)] flex-col overflow-hidden rounded-lg border bg-card/95 text-card-foreground shadow-lg backdrop-blur-md"
      >
        <div
          onPointerDown={handleDragStart}
          className="flex cursor-grab items-center justify-between border-b px-3 py-2 select-none active:cursor-grabbing"
        >
          <div className="flex items-center gap-1.5 text-sm font-semibold">
            <GripVertical className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <Package className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>{t("offlineDataPackage.title")}</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            aria-label={t("common.close")}
            onClick={handleRequestClose}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex border-b px-3 pt-2 text-xs">
          <button
            type="button"
            onClick={() => setActiveTab("create")}
            className={`border-b-2 px-2.5 pb-2 font-medium transition-colors ${
              activeTab === "create"
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {t("offlineDataPackage.tabCreate")}
          </button>
          <button
            type="button"
            onClick={() => {
              setDrawing(false);
              setActiveTab("saved");
            }}
            className={`border-b-2 px-2.5 pb-2 font-medium transition-colors ${
              activeTab === "saved"
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {t("offlineDataPackage.tabSaved", { count: savedPackages.length })}
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-3 text-xs">
          {!canExportData && activeTab === "create" ? (
            <div
              role="alert"
              data-testid="offline-package-export-denied"
              className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-destructive"
            >
              {t("offlineDataPackage.exportDenied")}
            </div>
          ) : null}

          {!storageAvailable ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-destructive">
              {t("offlineDataPackage.storageUnavailable")}
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="space-y-1.5 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-destructive"
            >
              <div>{error}</div>
              {!result && errorFailures.length > 0 ? (
                <div
                  data-testid="offline-package-error-failures"
                  className="rounded border border-destructive/30 bg-background/60 p-1.5 text-[11px] text-destructive"
                >
                  <div className="font-medium">
                    {t("offlineDataPackage.failuresHeading", { count: errorFailures.length })}
                  </div>
                  <ul className="mt-1 space-y-0.5 ps-4">
                    {errorFailures.map((failure) => (
                      <li key={failure.layerId} className="list-disc">
                        {failure.failedTileCount && failure.totalTileCount
                          ? t("offlineDataPackage.failureTilesPartial", {
                              layer: failure.layerName,
                              failed: failure.failedTileCount,
                              total: failure.totalTileCount,
                              message: formatFailureMessage(failure),
                            })
                          : t("offlineDataPackage.failureLayerError", {
                              layer: failure.layerName,
                              message: formatFailureMessage(failure),
                            })}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {activeTab === "saved" ? (
            <OfflineDataPackageSavedList
              packages={savedPackages}
              loaded={savedLoaded}
              loadError={savedLoadError}
              activePackageId={activePackageId}
              openingId={openingId}
              openingDisabled={running}
              deletingId={deletingId}
              onRetry={() => void refreshSavedPackages()}
              onOpenPackage={(entry) => void handleOpenSavedPackage(entry)}
              onDeletePackage={(entry) => void handleDeleteSavedPackage(entry)}
            />
          ) : (
            <>
              <div className="space-y-1">
                <Label htmlFor="offline-pkg-name" className="text-xs">
                  {t("offlineDataPackage.packageName")}
                </Label>
                <Input
                  id="offline-pkg-name"
                  value={packageName}
                  onChange={(e) => setPackageName(e.target.value)}
                  placeholder={t("offlineDataPackage.packageNamePlaceholder")}
                  disabled={running}
                  className="h-8 text-xs"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">
                    {t("offlineDataPackage.layersHeading")}
                  </span>
                  {classified.supported.length > 0 ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={running}
                        onClick={() =>
                          setSelectedIds(new Set(classified.supported.map((e) => e.layer.id)))
                        }
                        className="text-[11px] text-primary hover:underline disabled:opacity-50"
                      >
                        {t("offlineDataPackage.selectAll")}
                      </button>
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => setSelectedIds(new Set())}
                        className="text-[11px] text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
                      >
                        {t("offlineDataPackage.clearSelection")}
                      </button>
                    </div>
                  ) : null}
                </div>

                {layers.length === 0 ? (
                  <p className="rounded-md border border-dashed p-2.5 text-muted-foreground">
                    {t("offlineDataPackage.noProjectLayers")}
                  </p>
                ) : classified.supported.length === 0 ? (
                  <p className="rounded-md border border-dashed p-2.5 text-muted-foreground">
                    {t("offlineDataPackage.noSupportedLayers")}
                  </p>
                ) : (
                  <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-1.5">
                    {classified.supported.map((entry) => {
                      const checked = effectiveSelectedIds.has(entry.layer.id);
                      const est = estimateByLayerId.get(entry.layer.id);
                      return (
                        <label
                          key={entry.layer.id}
                          className="flex cursor-pointer items-start gap-2 rounded px-1.5 py-1 hover:bg-accent/50"
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5 h-3.5 w-3.5 accent-primary"
                            checked={checked}
                            disabled={running}
                            onChange={() => toggleLayer(entry.layer.id)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {entry.layer.name}
                              </span>
                              <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                                {t(`offlineDataPackage.kind.${entry.kind}`)}
                              </span>
                              {!entry.layer.visible ? (
                                <span className="shrink-0 rounded bg-muted/70 px-1 py-0.5 text-[10px] text-muted-foreground">
                                  {t("offlineDataPackage.layerHiddenBadge")}
                                </span>
                              ) : null}
                            </div>
                            {est ? (
                              <div className="mt-0.5 text-[11px] text-muted-foreground">
                                {est.featureCount !== null
                                  ? `${t("offlineDataPackage.summaryFeatureCount", { count: est.featureCount })} · `
                                  : est.tileCount > 0
                                    ? `${t("offlineDataPackage.summaryTileCount", { count: est.tileCount })} · `
                                    : ""}
                                {est.isEstimateApproximate ? "~" : ""}
                                {formatBytes(est.estimatedBytes)}
                              </div>
                            ) : null}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}

                {classified.unsupported.length > 0 ? (
                  <div
                    data-testid="offline-package-unsupported-layers"
                    className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[11px]"
                  >
                    <div className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-300">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {t("offlineDataPackage.unsupportedHeading", {
                          count: classified.unsupported.length,
                        })}
                      </span>
                    </div>
                    <ul className="mt-1 space-y-1 ps-5 text-muted-foreground">
                      {classified.unsupported.map((entry) => (
                        <li key={entry.layer.id} className="list-disc">
                          <span className="font-medium text-foreground">{entry.layer.name}</span>:{" "}
                          {t(`offlineDataPackage.unsupportedReason.${entry.reason}`)}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">
                    {t("offlineDataPackage.areaHeading")}
                  </span>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant={drawing ? "default" : "outline"}
                      className="h-6 px-2 text-[11px]"
                      disabled={running}
                      onClick={() => setDrawing((d) => !d)}
                    >
                      <Scan className="me-1 h-3 w-3" />
                      {drawing
                        ? t("offlineDataPackage.drawingArea")
                        : t("offlineDataPackage.drawArea")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      disabled={running}
                      onClick={handleUseView}
                    >
                      {t("offlineDataPackage.useView")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      disabled={
                        running || (!selectedLayersExtent && !selectedLayersCrossAntimeridian)
                      }
                      onClick={handleUseLayersExtent}
                    >
                      <Layers className="me-1 h-3 w-3" />
                      {t("offlineDataPackage.useLayersExtent")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[11px]"
                      disabled={running}
                      aria-label={t("offlineDataPackage.clearArea")}
                      onClick={() => applyCoords(EMPTY_COORDS)}
                    >
                      <Eraser className="h-3 w-3" />
                    </Button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  {(["west", "south", "east", "north"] as const).map((field) => (
                    <div key={field} className="space-y-0.5">
                      <Label
                        htmlFor={`offline-pkg-${field}`}
                        className="text-[11px] text-muted-foreground"
                      >
                        {t(`offlineDataPackage.${field}`)}
                      </Label>
                      <Input
                        id={`offline-pkg-${field}`}
                        value={coords[field]}
                        disabled={running}
                        onChange={(e) => {
                          setCoords((prev) => ({ ...prev, [field]: e.target.value }));
                        }}
                        onBlur={() => setPlanCoords(coords)}
                        className="h-7 text-xs"
                      />
                    </div>
                  ))}
                </div>
                {bboxInvalid ? (
                  <p className="text-[11px] text-destructive">
                    {t("offlineDataPackage.invalidBbox")}
                  </p>
                ) : null}
              </div>

              {selectedHasTileLayers ? (
                <div className="space-y-1">
                  <span className="font-medium text-foreground">
                    {t("offlineDataPackage.zoomRange")}
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    <div className="space-y-0.5">
                      <Label
                        htmlFor="offline-pkg-min-zoom"
                        className="text-[11px] text-muted-foreground"
                      >
                        {t("offlineDataPackage.minZoom")}
                      </Label>
                      <Input
                        id="offline-pkg-min-zoom"
                        type="number"
                        min={0}
                        max={24}
                        value={minZoom}
                        disabled={running}
                        onChange={(e) => setMinZoom(e.target.value)}
                        className="h-7 text-xs"
                      />
                    </div>
                    <div className="space-y-0.5">
                      <Label
                        htmlFor="offline-pkg-max-zoom"
                        className="text-[11px] text-muted-foreground"
                      >
                        {t("offlineDataPackage.maxZoom")}
                      </Label>
                      <Input
                        id="offline-pkg-max-zoom"
                        type="number"
                        min={0}
                        max={24}
                        value={maxZoom}
                        disabled={running}
                        onChange={(e) => setMaxZoom(e.target.value)}
                        className="h-7 text-xs"
                      />
                    </div>
                  </div>
                  {zoomInvalid ? (
                    <p className="text-[11px] text-destructive">
                      {t("offlineDataPackage.invalidZoom")}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {plan ? (
                <div
                  data-testid="offline-package-plan-summary"
                  className="space-y-1.5 rounded-md border bg-muted/40 p-2.5 text-[11px]"
                >
                  <div className="font-medium text-foreground">
                    {t("offlineDataPackage.summaryHeading")}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
                    <span>
                      {t("offlineDataPackage.summaryLayers", {
                        count: plan.selectedLayers.length,
                      })}
                    </span>
                    <span>·</span>
                    <span>
                      {t("offlineDataPackage.summaryAreaKm2", {
                        area: formatAreaKm2(plan.areaKm2, appLocale),
                      })}
                    </span>
                    {plan.hasTileLayers ? (
                      <>
                        <span>·</span>
                        <span>
                          {t("offlineDataPackage.summaryZoomRange", {
                            min: plan.minZoom,
                            max: plan.maxZoom,
                          })}
                        </span>
                      </>
                    ) : null}
                  </div>
                  <div className="font-medium text-foreground">
                    {plan.selectedLayers.some((l) => l.isEstimateApproximate)
                      ? t("offlineDataPackage.summaryEstimatedSizeApprox", {
                          size: formatBytes(plan.totalEstimatedBytes),
                        })
                      : t("offlineDataPackage.summaryEstimatedSize", {
                          size: formatBytes(plan.totalEstimatedBytes),
                        })}
                  </div>
                  <div className="text-muted-foreground">
                    {plan.totalVectorBytes > 0 && plan.totalTileCount > 0
                      ? t("offlineDataPackage.summaryBreakdown", {
                          vector: formatBytes(plan.totalVectorBytes),
                          tiles: formatBytes(plan.totalTileBytes),
                          count: plan.totalTileCount,
                        })
                      : plan.totalTileCount > 0
                        ? t("offlineDataPackage.summaryTilesOnly", {
                            tiles: formatBytes(plan.totalTileBytes),
                            count: plan.totalTileCount,
                          })
                        : t("offlineDataPackage.summaryVectorOnly", {
                            vector: formatBytes(plan.totalVectorBytes),
                          })}
                  </div>
                  <div className="flex items-start gap-1 text-muted-foreground">
                    <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>{t("offlineDataPackage.credentialsNotice")}</span>
                  </div>
                  <div className="text-muted-foreground">{t("offlineDataPackage.basemapNote")}</div>
                  {plan.hasTileLayers && !mapCapabilities.nativeMapInstance ? (
                    <div
                      data-testid="offline-package-maplibre-renderer-notice"
                      className="text-amber-700 dark:text-amber-300"
                    >
                      {t("offlineDataPackage.warningMaplibreRenderer")}
                    </div>
                  ) : null}

                  {plan.warnings.includes("exceedsTileCap") ? (
                    <div className="text-destructive">
                      {t("offlineDataPackage.warningExceedsTileCap", {
                        max: MAX_OFFLINE_PACKAGE_TILES.toLocaleString(),
                      })}
                    </div>
                  ) : null}
                  {plan.warnings.includes("provisionalTileCap") ? (
                    <div className="text-amber-700 dark:text-amber-300">
                      {t("offlineDataPackage.warningExceedsTileCapProvisional", {
                        max: MAX_OFFLINE_PACKAGE_TILES.toLocaleString(),
                      })}
                    </div>
                  ) : null}
                  {plan.warnings.includes("tooManyTiles") ? (
                    <div className="text-amber-700 dark:text-amber-300">
                      {t("offlineDataPackage.warningTooManyTiles", { count: plan.totalTileCount })}
                    </div>
                  ) : null}
                  {plan.warnings.includes("largePackage") ? (
                    <div className="text-amber-700 dark:text-amber-300">
                      {t("offlineDataPackage.warningLargePackage", {
                        size: formatBytes(plan.totalEstimatedBytes),
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {running && progress ? (
                <div className="space-y-1.5 rounded-md border bg-muted/30 p-2.5">
                  <div className="flex items-center gap-1.5 text-xs text-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                    <span className="truncate">{progressText}</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full bg-primary transition-all"
                      style={{ width: `${Math.min(100, Math.max(5, progressPct))}%` }}
                    />
                  </div>
                </div>
              ) : null}

              {result ? (
                <div
                  data-testid="offline-package-result"
                  className="space-y-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-[11px]"
                >
                  <div className="flex items-center gap-1.5 font-medium text-emerald-800 dark:text-emerald-300">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {t("offlineDataPackage.successSummary", {
                        name: result.summary.name,
                        count: result.summary.layerCount,
                        size: formatBytes(result.summary.totalBytes),
                      })}
                    </span>
                  </div>
                  {result.credentialsRedactedCount > 0 ? (
                    <div className="text-muted-foreground">
                      {t("offlineDataPackage.credentialsStripped", {
                        count: result.credentialsRedactedCount,
                      })}
                    </div>
                  ) : null}
                  {result.truncatedLayers.length > 0 ? (
                    <div
                      data-testid="offline-package-truncated-layers"
                      className="rounded border border-amber-500/40 bg-amber-500/10 p-1.5 text-amber-900 dark:text-amber-200"
                    >
                      <div className="font-medium">
                        {t("offlineDataPackage.truncatedHeading", {
                          count: result.truncatedLayers.length,
                        })}
                      </div>
                      <ul className="mt-1 space-y-0.5 ps-4">
                        {result.truncatedLayers.map((item) => (
                          <li key={item.id} className="list-disc">
                            {t("offlineDataPackage.truncatedLayerDetail", {
                              layer: item.name,
                              count: item.featureCount,
                            })}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {result.failures.length > 0 ? (
                    <div className="rounded border border-amber-500/40 bg-amber-500/10 p-1.5 text-amber-900 dark:text-amber-200">
                      <div className="font-medium">
                        {t("offlineDataPackage.failuresHeading", {
                          count: result.failures.length,
                        })}
                      </div>
                      <ul className="mt-1 space-y-0.5 ps-4">
                        {result.failures.map((failure) => (
                          <li key={failure.layerId} className="list-disc">
                            {failure.failedTileCount && failure.totalTileCount
                              ? t("offlineDataPackage.failureTilesPartial", {
                                  layer: failure.layerName,
                                  failed: failure.failedTileCount,
                                  total: failure.totalTileCount,
                                  message: formatFailureMessage(failure),
                                })
                              : t("offlineDataPackage.failureLayerError", {
                                  layer: failure.layerName,
                                  message: formatFailureMessage(failure),
                                })}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="h-7 w-full text-xs"
                    disabled={openingId === result.summary.id}
                    onClick={() => void handleOpenSavedPackage(result.summary)}
                  >
                    <FolderOpen className="me-1.5 h-3.5 w-3.5" />
                    {t("offlineDataPackage.openNow")}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>

        {activeTab === "create" ? (
          <div className="flex items-center justify-end gap-2 border-t px-3 py-2">
            {running ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => abortRef.current?.abort()}
              >
                {t("offlineDataPackage.cancelButton")}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                className="w-full"
                disabled={!canCreate}
                onClick={() => void handleCreatePackage()}
              >
                <Download className="me-1.5 h-3.5 w-3.5" />
                {t("offlineDataPackage.createButton")}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </>
  );
}
