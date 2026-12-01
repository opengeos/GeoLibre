import {
  excludeHiddenFieldsFromGeojson,
  resolveLayerCapabilities,
  useAppCapability,
  useAppStore,
  useLayersWhen,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { FeatureCollection } from "geojson";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  createMapEngineCaptureDriver,
  DEFAULT_CHIP_SIZE,
  DEFAULT_PADDING_PCT,
  exportPerFeatureImages,
  listFeatureAttributeFields,
  MAX_CHIP_SIZE,
  MAX_PADDING_PCT,
  MIN_CHIP_SIZE,
  parsePerFeatureExportInputs,
  prepareFeatureExportPlan,
  savePerFeatureExportZip,
  validatePerFeatureExportInputs,
  type FeatureExportScope,
  type FeatureMaskMode,
  type PerFeatureCaptureDriver,
} from "../../lib/per-feature-export";
import { resolveLayerGeojson } from "../../lib/vector-export";

/** Injectable map/file I/O hooks so component tests can exercise the dialog without WebGL. */
export interface PerFeatureExportDialogServices {
  createDriver: (engine: MapEngine | null | undefined) => PerFeatureCaptureDriver | null;
  resolveGeojson: typeof resolveLayerGeojson;
  saveZip: typeof savePerFeatureExportZip;
}

export const DEFAULT_PER_FEATURE_EXPORT_SERVICES: PerFeatureExportDialogServices = {
  createDriver: createMapEngineCaptureDriver,
  resolveGeojson: resolveLayerGeojson,
  saveZip: savePerFeatureExportZip,
};

export interface PerFeatureExportProgress {
  current: number;
  total: number;
  phase: "capturing" | "packaging";
}

export interface PerFeatureExportStatus {
  kind: "error" | "success" | "info";
  message: string;
}

export interface PerFeatureExportFormState {
  layerId: string;
  scope: FeatureExportScope;
  nameField: string;
  widthInput: string;
  heightInput: string;
  paddingInput: string;
  includeMask: boolean;
  maskMode: FeatureMaskMode;
  includeBboxJson: boolean;
  maxFeaturesInput: string;
}

const INITIAL_FORM: PerFeatureExportFormState = {
  layerId: "",
  scope: "all",
  nameField: "",
  widthInput: String(DEFAULT_CHIP_SIZE),
  heightInput: String(DEFAULT_CHIP_SIZE),
  paddingInput: String(DEFAULT_PADDING_PCT),
  includeMask: true,
  maskMode: "binary",
  includeBboxJson: true,
  maxFeaturesInput: "",
};

/**
 * State, layer feature resolution, validation, progress, and abortable export
 * orchestration backing {@link PerFeatureExportDialog}.
 */
export function usePerFeatureExport(args: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mapControllerRef: React.RefObject<MapEngine | null>;
  initialLayerId: string | null;
  services: PerFeatureExportDialogServices;
}) {
  const { open, onOpenChange, mapControllerRef, initialLayerId, services } = args;
  const { t } = useTranslation();
  const layers = useLayersWhen(open);
  const activeLayerId = useAppStore((s) => s.selectedLayerId);
  const selectedFeatureIds = useAppStore((s) => s.selectedFeatureIds);
  const deploymentAllowsExportData = useAppStore((s) =>
    s.deploymentCapabilities.has("export:data"),
  );
  const exportDataCapability = useAppCapability("export:data");
  const canExportData = deploymentAllowsExportData && exportDataCapability.granted;

  const eligibleLayers = useMemo(
    () =>
      layers.filter((layer) => layer.type === "geojson" && resolveLayerCapabilities(layer).export),
    [layers],
  );

  const [form, setForm] = useState<PerFeatureExportFormState>(INITIAL_FORM);
  const [asyncResolved, setAsyncResolved] = useState<{
    layerId: string;
    collection: FeatureCollection;
  } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState<PerFeatureExportProgress | null>(null);
  const [status, setStatus] = useState<PerFeatureExportStatus | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const wasOpenRef = useRef(false);

  const patchForm = useCallback((patch: Partial<PerFeatureExportFormState>) => {
    setForm((current) => ({ ...current, ...patch }));
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  // Pick a sensible initial layer and reset transient status each time the dialog opens.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const preferred =
      (initialLayerId && eligibleLayers.find((l) => l.id === initialLayerId)?.id) ||
      (activeLayerId && eligibleLayers.find((l) => l.id === activeLayerId)?.id) ||
      eligibleLayers[0]?.id ||
      "";
    setForm((current) => ({ ...current, layerId: preferred, scope: "all", nameField: "" }));
    setStatus(null);
    setProgress(null);
  }, [open, initialLayerId, activeLayerId, eligibleLayers]);

  // Keep selected layer valid if the previously chosen layer is removed while open.
  useEffect(() => {
    if (!open) return;
    if (form.layerId && eligibleLayers.some((l) => l.id === form.layerId)) return;
    patchForm({ layerId: eligibleLayers[0]?.id ?? "", nameField: "" });
  }, [open, form.layerId, eligibleLayers, patchForm]);

  const selectedLayer: GeoLibreLayer | null = useMemo(
    () => eligibleLayers.find((layer) => layer.id === form.layerId) ?? null,
    [eligibleLayers, form.layerId],
  );

  // Resolve source-backed GeoJSON layers asynchronously, clearing any previous
  // layer's cached features before starting resolution so stale data can never
  // be planned or exported under the newly selected layer.
  useEffect(() => {
    setAsyncResolved(null);
    if (!open || !selectedLayer || selectedLayer.geojson) {
      return;
    }
    const targetLayerId = selectedLayer.id;
    let cancelled = false;
    void services
      .resolveGeojson(selectedLayer, mapControllerRef.current?.getMap() ?? undefined)
      .then((collection) => {
        if (!cancelled && collection) {
          setAsyncResolved({ layerId: targetLayerId, collection });
        }
      })
      .catch(() => {
        if (!cancelled) setAsyncResolved(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, selectedLayer, mapControllerRef, services]);

  const rawCollection = useMemo(() => {
    if (!open || !selectedLayer) return null;
    if (selectedLayer.geojson) return selectedLayer.geojson;
    return asyncResolved?.layerId === selectedLayer.id ? asyncResolved.collection : null;
  }, [open, selectedLayer, asyncResolved]);

  // Strip excluded fields (GeoLibreLayer.fieldVisibility) before listing
  // filename choices, planning, or writing metadata/manifest entries.
  const resolvedCollection = useMemo(() => {
    if (!rawCollection || !selectedLayer) return null;
    return selectedLayer.fieldVisibility
      ? excludeHiddenFieldsFromGeojson(rawCollection, selectedLayer.fieldVisibility)
      : rawCollection;
  }, [rawCollection, selectedLayer]);

  const layerSelectionIds = useMemo(
    () => (selectedLayer && selectedLayer.id === activeLayerId ? selectedFeatureIds : []),
    [selectedLayer, activeLayerId, selectedFeatureIds],
  );
  const hasSelection = layerSelectionIds.length > 0;
  const effectiveScope: FeatureExportScope =
    form.scope === "selected" && hasSelection ? "selected" : "all";

  const attributeFields = useMemo(
    () => listFeatureAttributeFields(resolvedCollection),
    [resolvedCollection],
  );

  useEffect(() => {
    if (form.nameField && !attributeFields.includes(form.nameField)) {
      patchForm({ nameField: "" });
    }
  }, [attributeFields, form.nameField, patchForm]);

  const parsed = useMemo(() => parsePerFeatureExportInputs(form), [form]);
  const allPlan = useMemo(
    () =>
      prepareFeatureExportPlan(resolvedCollection, {
        scope: "all",
        paddingPct: DEFAULT_PADDING_PCT,
      }),
    [resolvedCollection],
  );
  const selectedPlan = useMemo(
    () =>
      prepareFeatureExportPlan(resolvedCollection, {
        scope: "selected",
        selectedFeatureIds: layerSelectionIds,
        paddingPct: DEFAULT_PADDING_PCT,
      }),
    [resolvedCollection, layerSelectionIds],
  );
  const activePlan = useMemo(
    () =>
      prepareFeatureExportPlan(resolvedCollection, {
        scope: effectiveScope,
        selectedFeatureIds: layerSelectionIds,
        nameField: form.nameField || undefined,
        paddingPct: Number.isFinite(parsed.paddingPct) ? parsed.paddingPct : DEFAULT_PADDING_PCT,
        includeMask: form.includeMask,
        includeBboxJson: form.includeBboxJson,
        maxFeatures:
          parsed.maxFeatures !== null &&
          Number.isFinite(parsed.maxFeatures) &&
          parsed.maxFeatures > 0
            ? parsed.maxFeatures
            : null,
      }),
    [
      resolvedCollection,
      effectiveScope,
      layerSelectionIds,
      form.nameField,
      form.includeMask,
      form.includeBboxJson,
      parsed,
    ],
  );

  const mapSupportsFlatCapture = Boolean(mapControllerRef.current?.capabilities.flatProjection);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen && exporting) return;
      onOpenChange(nextOpen);
    },
    [exporting, onOpenChange],
  );

  const handleCancelExport = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleExport = async (event: React.FormEvent) => {
    event.preventDefault();
    setStatus(null);
    if (!canExportData) {
      setStatus({
        kind: "error",
        message: exportDataCapability.reason ?? t("perFeatureExport.errors.exportFailed"),
      });
      return;
    }
    if (!selectedLayer) {
      setStatus({ kind: "error", message: t("perFeatureExport.errors.noLayer") });
      return;
    }
    const validationError = validatePerFeatureExportInputs(parsed);
    if (validationError === "invalidSize") {
      setStatus({
        kind: "error",
        message: t("perFeatureExport.errors.invalidSize", {
          min: MIN_CHIP_SIZE,
          max: MAX_CHIP_SIZE,
        }),
      });
      return;
    }
    if (validationError === "invalidPadding") {
      setStatus({
        kind: "error",
        message: t("perFeatureExport.errors.invalidPadding", { max: MAX_PADDING_PCT }),
      });
      return;
    }
    if (validationError === "invalidMaxFeatures") {
      setStatus({ kind: "error", message: t("perFeatureExport.errors.invalidMaxFeatures") });
      return;
    }
    if (!resolvedCollection || activePlan.items.length === 0) {
      setStatus({ kind: "error", message: t("perFeatureExport.errors.noFeatures") });
      return;
    }
    const driver = services.createDriver(mapControllerRef.current);
    if (!driver) {
      setStatus({ kind: "error", message: t("perFeatureExport.errors.mapNotReady") });
      return;
    }

    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    const startProjectGeneration = useAppStore.getState().projectGeneration;
    let projectReplaced = false;
    // Abort synchronously if newProject() or loadProject() replaces the project
    // while the dialog stays mounted, and skip restoring the old project's camera.
    const unsubscribeProject = useAppStore.subscribe((state) => {
      if (state.projectGeneration !== startProjectGeneration) {
        projectReplaced = true;
        controller.abort();
      }
    });
    setExporting(true);
    setProgress({ current: 0, total: activePlan.items.length, phase: "capturing" });

    try {
      const result = await exportPerFeatureImages({
        driver,
        layer: selectedLayer,
        collection: resolvedCollection,
        options: {
          scope: effectiveScope,
          selectedFeatureIds: layerSelectionIds,
          nameField: form.nameField || undefined,
          width: parsed.width,
          height: parsed.height,
          paddingPct: parsed.paddingPct,
          includeMask: form.includeMask,
          maskMode: form.maskMode,
          includeBboxJson: form.includeBboxJson,
          maxFeatures: parsed.maxFeatures,
        },
        callbacks: {
          signal: controller.signal,
          shouldRestoreView: () =>
            !projectReplaced && useAppStore.getState().projectGeneration === startProjectGeneration,
          onProgress: (current, total) => setProgress({ current, total, phase: "capturing" }),
          onBeforeSave: () =>
            setProgress((prev) =>
              prev ? { ...prev, current: prev.total, phase: "packaging" } : null,
            ),
        },
      });
      if (projectReplaced || useAppStore.getState().projectGeneration !== startProjectGeneration) {
        return;
      }
      const savedPath = await services.saveZip(result.zipBytes, result.filename);
      if (savedPath !== null && !projectReplaced) {
        setStatus({
          kind: "success",
          message: t("perFeatureExport.success", {
            count: result.manifest.exportedCount,
            filename: result.filename,
          }),
        });
      }
    } catch (error) {
      if (projectReplaced || useAppStore.getState().projectGeneration !== startProjectGeneration) {
        return;
      }
      const cancelled =
        controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError");
      setStatus(
        cancelled
          ? { kind: "info", message: t("perFeatureExport.cancelled") }
          : {
              kind: "error",
              message:
                error instanceof Error && error.message
                  ? error.message
                  : t("perFeatureExport.errors.exportFailed"),
            },
      );
    } finally {
      unsubscribeProject();
      if (abortRef.current === controller) abortRef.current = null;
      setExporting(false);
      setProgress(null);
    }
  };

  return {
    eligibleLayers,
    selectedLayer,
    form,
    patchForm,
    setStatus,
    hasSelection,
    effectiveScope,
    attributeFields,
    parsed,
    allPlan,
    selectedPlan,
    activePlan,
    canExportData,
    mapSupportsFlatCapture,
    exporting,
    progress,
    status,
    handleOpenChange,
    handleCancelExport,
    handleExport,
  };
}
