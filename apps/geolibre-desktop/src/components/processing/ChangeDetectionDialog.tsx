import { useAppStore, useLayersWhen } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
} from "@geolibre/ui";
import { ArrowLeftRight, Layers, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  extractNumericFields,
  runClassTransitionAnalysis,
  runContinuousChangeDetection,
  type ClassTransitionWorkflowResult,
  type ContinuousChangeDetectionResult,
} from "../../lib/change-detection-workflow";
import { markLayerAsProcessingOutput } from "../../lib/processing-output";

interface ChangeDetectionDialogProps {
  mapControllerRef: RefObject<MapEngine | null>;
}

/**
 * Interactive Change Detection dialog wired to `@geolibre/core`'s
 * `computeSpectralChangeStats`, `computeClassTransitionMatrix`, and
 * `extractChangePolygons`.
 */
export function ChangeDetectionDialog({ mapControllerRef }: ChangeDetectionDialogProps) {
  const { t } = useTranslation();
  const open = useAppStore((s) => s.ui.changeDetectionOpen);
  const setOpen = useAppStore((s) => s.setChangeDetectionOpen);
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);
  const setLayerStyle = useAppStore((s) => s.setLayerStyle);
  const layers = useLayersWhen(open);

  const vectorLayers = useMemo(
    () => layers.filter((l) => Boolean(l.geojson && l.geojson.features.length > 0)),
    [layers],
  );

  const [analysisMode, setAnalysisMode] = useState<"spectral" | "transition">("spectral");
  const [sourceMode, setSourceMode] = useState<"two-layers" | "two-fields">("two-fields");
  const [beforeLayerId, setBeforeLayerId] = useState<string>("");
  const [afterLayerId, setAfterLayerId] = useState<string>("");
  const [beforeField, setBeforeField] = useState<string>("");
  const [afterField, setAfterField] = useState<string>("");
  const [gridSize, setGridSize] = useState<number>(32);
  const [threshold, setThreshold] = useState<string>("0.15");
  const [minClusterPixels, setMinClusterPixels] = useState<string>("1");
  const [error, setError] = useState<string | null>(null);
  const [spectralResult, setSpectralResult] = useState<{
    result: ContinuousChangeDetectionResult;
    sourceLabel: string;
    beforeField: string;
    afterField: string;
  } | null>(null);
  const [transitionResult, setTransitionResult] = useState<ClassTransitionWorkflowResult | null>(
    null,
  );
  const [addedLayerNotice, setAddedLayerNotice] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  // Reset transient feedback and default source mode ONLY when opening the dialog,
  // not whenever adding an output layer mutates the store's layer list.
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) return;
    if (justOpened) {
      setError(null);
      setAddedLayerNotice(null);
      setSourceMode(vectorLayers.length >= 2 ? "two-layers" : "two-fields");
    }
    if (vectorLayers.length > 0) {
      const firstId = vectorLayers[0].id;
      const secondId = vectorLayers[1]?.id ?? firstId;
      setBeforeLayerId((prev) => (vectorLayers.some((l) => l.id === prev) ? prev : firstId));
      setAfterLayerId((prev) => (vectorLayers.some((l) => l.id === prev) ? prev : secondId));
    }
  }, [open, vectorLayers]);

  const beforeLayer = vectorLayers.find((l) => l.id === beforeLayerId) ?? vectorLayers[0];
  const afterLayer =
    sourceMode === "two-fields"
      ? beforeLayer
      : (vectorLayers.find((l) => l.id === afterLayerId) ?? vectorLayers[1] ?? beforeLayer);

  const beforeFields = useMemo(
    () => (beforeLayer?.geojson ? extractNumericFields(beforeLayer.geojson.features) : []),
    [beforeLayer],
  );
  const afterFields = useMemo(
    () => (afterLayer?.geojson ? extractNumericFields(afterLayer.geojson.features) : []),
    [afterLayer],
  );

  useEffect(() => {
    if (!open || !beforeLayer) return;
    setBeforeField((prev) => (beforeFields.includes(prev) ? prev : (beforeFields[0] ?? "")));
  }, [open, beforeLayer, beforeFields]);

  useEffect(() => {
    if (!open || !afterLayer) return;
    const preferred =
      sourceMode === "two-fields"
        ? (afterFields[1] ?? afterFields[0] ?? "")
        : (afterFields[0] ?? "");
    setAfterField((prev) => (afterFields.includes(prev) ? prev : preferred));
  }, [open, afterLayer, afterFields, sourceMode]);

  const handleRun = () => {
    setError(null);
    setAddedLayerNotice(null);
    if (!beforeLayer?.geojson || !afterLayer?.geojson) {
      setError(t("changeDetection.errorNoLayer"));
      return;
    }
    if (!beforeField || !afterField) {
      setError(t("changeDetection.errorNoFields"));
      return;
    }
    try {
      if (analysisMode === "spectral") {
        const parsedThreshold = Number(threshold);
        const parsedMinCluster = Math.max(1, Math.round(Number(minClusterPixels) || 1));
        if (!Number.isFinite(parsedThreshold) || parsedThreshold < 0) {
          setError(t("changeDetection.errorInvalidThreshold"));
          return;
        }
        const res = runContinuousChangeDetection({
          beforeFeatures: beforeLayer.geojson.features,
          afterFeatures: afterLayer.geojson.features,
          beforeField,
          afterField,
          gridSize,
          threshold: parsedThreshold,
          minClusterPixels: parsedMinCluster,
        });
        setSpectralResult({
          result: res,
          sourceLabel:
            sourceMode === "two-layers" && afterLayer && afterLayer.id !== beforeLayer.id
              ? `${beforeLayer.name} → ${afterLayer.name}`
              : beforeLayer.name,
          beforeField,
          afterField,
        });
        setTransitionResult(null);
      } else {
        const res = runClassTransitionAnalysis({
          beforeFeatures: beforeLayer.geojson.features,
          afterFeatures: afterLayer.geojson.features,
          beforeField,
          afterField,
          gridSize,
        });
        setTransitionResult(res);
        setSpectralResult(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddPolygonsLayer = () => {
    if (!spectralResult || spectralResult.result.polygons.features.length === 0) return;
    const {
      result,
      sourceLabel,
      beforeField: resBeforeField,
      afterField: resAfterField,
    } = spectralResult;
    const name = `${sourceLabel} (${resBeforeField} → ${resAfterField})`;
    const layerId = addGeoJsonLayer(name, result.polygons);
    setLayerStyle(layerId, {
      vectorStyleMode: "expression",
      vectorStyleExpression: JSON.stringify([
        "match",
        ["get", "direction"],
        "gain",
        "#10b981",
        "loss",
        "#ef4444",
        "#94a3b8",
      ]),
      fillOpacity: 0.55,
      strokeColor: "#0f172a",
      strokeWidth: 1.2,
    });
    markLayerAsProcessingOutput(layerId);
    const [w, s, e, n] = result.bounds;
    mapControllerRef.current?.fitBounds([w, s, e, n]);
    setAddedLayerNotice(
      t("changeDetection.layerAdded", {
        count: result.polygons.features.length,
      }),
    );
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ArrowLeftRight className="h-4 w-4" />
            {t("changeDetection.title")}
          </DialogTitle>
          <DialogDescription>{t("changeDetection.description")}</DialogDescription>
        </DialogHeader>

        {vectorLayers.length === 0 ? (
          <p className="py-4 text-sm text-muted-foreground">{t("changeDetection.emptyLayers")}</p>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="cd-analysis-mode">{t("changeDetection.analysisMode")}</Label>
                <Select
                  id="cd-analysis-mode"
                  value={analysisMode}
                  onChange={(e) => {
                    setAnalysisMode(e.target.value as "spectral" | "transition");
                    setSpectralResult(null);
                    setTransitionResult(null);
                  }}
                >
                  <option value="spectral">{t("changeDetection.modeSpectral")}</option>
                  <option value="transition">{t("changeDetection.modeTransition")}</option>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cd-source-mode">{t("changeDetection.comparisonSource")}</Label>
                <Select
                  id="cd-source-mode"
                  value={sourceMode}
                  onChange={(e) => setSourceMode(e.target.value as "two-layers" | "two-fields")}
                >
                  <option value="two-fields">{t("changeDetection.sourceTwoFields")}</option>
                  <option value="two-layers" disabled={vectorLayers.length < 2}>
                    {t("changeDetection.sourceTwoLayers")}
                  </option>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="cd-before-layer">{t("changeDetection.beforeLayer")}</Label>
                <Select
                  id="cd-before-layer"
                  value={beforeLayer?.id ?? ""}
                  onChange={(e) => setBeforeLayerId(e.target.value)}
                >
                  {vectorLayers.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </Select>
              </div>
              {sourceMode === "two-layers" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="cd-after-layer">{t("changeDetection.afterLayer")}</Label>
                  <Select
                    id="cd-after-layer"
                    value={afterLayer?.id ?? ""}
                    onChange={(e) => setAfterLayerId(e.target.value)}
                  >
                    {vectorLayers.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </Select>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="cd-grid-size">{t("changeDetection.gridResolution")}</Label>
                  <Select
                    id="cd-grid-size"
                    value={String(gridSize)}
                    onChange={(e) => setGridSize(Number(e.target.value))}
                  >
                    <option value="16">16 × 16</option>
                    <option value="32">32 × 32</option>
                    <option value="64">64 × 64</option>
                    <option value="128">128 × 128</option>
                  </Select>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="cd-before-field">{t("changeDetection.beforeField")}</Label>
                <Select
                  id="cd-before-field"
                  value={beforeField}
                  onChange={(e) => setBeforeField(e.target.value)}
                >
                  {beforeFields.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cd-after-field">{t("changeDetection.afterField")}</Label>
                <Select
                  id="cd-after-field"
                  value={afterField}
                  onChange={(e) => setAfterField(e.target.value)}
                >
                  {afterFields.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              {sourceMode === "two-layers" && (
                <div className="space-y-1.5">
                  <Label htmlFor="cd-grid-size-two">{t("changeDetection.gridResolution")}</Label>
                  <Select
                    id="cd-grid-size-two"
                    value={String(gridSize)}
                    onChange={(e) => setGridSize(Number(e.target.value))}
                  >
                    <option value="16">16 × 16</option>
                    <option value="32">32 × 32</option>
                    <option value="64">64 × 64</option>
                    <option value="128">128 × 128</option>
                  </Select>
                </div>
              )}
              {analysisMode === "spectral" && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="cd-threshold">{t("changeDetection.threshold")}</Label>
                    <Input
                      id="cd-threshold"
                      type="number"
                      step="0.05"
                      min="0"
                      value={threshold}
                      onChange={(e) => setThreshold(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="cd-min-cluster">{t("changeDetection.minClusterPixels")}</Label>
                    <Input
                      id="cd-min-cluster"
                      type="number"
                      min="1"
                      step="1"
                      value={minClusterPixels}
                      onChange={(e) => setMinClusterPixels(e.target.value)}
                    />
                  </div>
                </>
              )}
            </div>

            {error && (
              <p role="alert" className="rounded-md bg-destructive/10 p-2 text-xs text-destructive">
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <Button type="button" onClick={handleRun}>
                <Play className="me-1.5 h-3.5 w-3.5" />
                {t("changeDetection.run")}
              </Button>
            </div>

            {spectralResult && (
              <div className="space-y-3 rounded-md border p-3 text-xs">
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded bg-muted/50 p-2">
                    <div className="text-muted-foreground">
                      {t("changeDetection.percentChanged")}
                    </div>
                    <div className="text-sm font-semibold">
                      {spectralResult.result.stats.percentChanged.toFixed(1)}%
                    </div>
                  </div>
                  <div className="rounded bg-emerald-500/10 p-2">
                    <div className="text-muted-foreground">{t("changeDetection.gainPixels")}</div>
                    <div className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                      {spectralResult.result.stats.gainPixels}
                    </div>
                  </div>
                  <div className="rounded bg-red-500/10 p-2">
                    <div className="text-muted-foreground">{t("changeDetection.lossPixels")}</div>
                    <div className="text-sm font-semibold text-red-600 dark:text-red-400">
                      {spectralResult.result.stats.lossPixels}
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap gap-3 text-muted-foreground">
                  <span>
                    {t("changeDetection.meanDelta")}:{" "}
                    {spectralResult.result.stats.meanDelta.toFixed(3)}
                  </span>
                  <span>
                    {t("changeDetection.stdDelta")}:{" "}
                    {spectralResult.result.stats.stdDelta.toFixed(3)}
                  </span>
                  <span>
                    {t("changeDetection.rangeDelta")}: [
                    {spectralResult.result.stats.minDelta.toFixed(2)},{" "}
                    {spectralResult.result.stats.maxDelta.toFixed(2)}]
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 border-t pt-2">
                  <span className="text-muted-foreground">
                    {t("changeDetection.polygonCount", {
                      count: spectralResult.result.polygons.features.length,
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={spectralResult.result.polygons.features.length === 0}
                    onClick={handleAddPolygonsLayer}
                  >
                    <Layers className="me-1.5 h-3.5 w-3.5" />
                    {t("changeDetection.addPolygonsLayer")}
                  </Button>
                </div>
                {addedLayerNotice && (
                  <p role="status" className="text-emerald-600 dark:text-emerald-400">
                    {addedLayerNotice}
                  </p>
                )}
              </div>
            )}

            {transitionResult && (
              <div className="space-y-2 rounded-md border p-3 text-xs">
                <div className="flex items-center justify-between font-medium">
                  <span>{t("changeDetection.transitionSummary")}</span>
                  <span>
                    {transitionResult.matrix.percentChanged.toFixed(1)}%{" "}
                    {t("changeDetection.changed")}
                  </span>
                </div>
                <div className="max-h-48 overflow-y-auto">
                  <table className="w-full text-start">
                    <thead>
                      <tr className="border-b text-muted-foreground">
                        <th className="py-1 text-start">{t("changeDetection.fromClass")}</th>
                        <th className="py-1 text-start">{t("changeDetection.toClass")}</th>
                        <th className="py-1 text-end">{t("changeDetection.pixels")}</th>
                        <th className="py-1 text-end">{t("changeDetection.share")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {transitionResult.matrix.transitions.slice(0, 20).map((row) => (
                        <tr
                          key={`${row.fromClass}->${row.toClass}`}
                          className="border-b last:border-0"
                        >
                          <td className="py-1">{row.fromLabel}</td>
                          <td className="py-1">{row.toLabel}</td>
                          <td className="py-1 text-end font-mono">{row.pixels}</td>
                          <td className="py-1 text-end font-mono">
                            {(row.shareOfValid * 100).toFixed(1)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
