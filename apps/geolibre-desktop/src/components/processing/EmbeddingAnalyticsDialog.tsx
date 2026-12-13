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
import { Layers, MapPin, Play, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  detectEmbeddingSources,
  extractFeatureEmbeddings,
  runFewShotBinaryWorkflow,
  runMultiClassPrototypeWorkflow,
  runSimilaritySearch,
  type EmbeddingSourceSpec,
  type FewShotBinaryWorkflowResult,
  type MultiClassWorkflowResult,
  type SimilarityWorkflowResult,
} from "../../lib/embedding-analytics-workflow";
import { markLayerAsProcessingOutput } from "../../lib/processing-output";

interface EmbeddingAnalyticsDialogProps {
  mapControllerRef: RefObject<MapEngine | null>;
}

const MULTI_CLASS_PALETTE = [
  "#2563eb",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#8b5cf6",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
];

/**
 * Interactive Embedding Similarity & Few-Shot Classification dialog wired to
 * `@geolibre/core`'s `findSimilarEmbeddings`, `trainFewShotBinaryClassifier`,
 * `predictFewShotBinary`, `trainMultiClassPrototypes`, and
 * `predictMultiClassPrototype`.
 */
export function EmbeddingAnalyticsDialog({ mapControllerRef }: EmbeddingAnalyticsDialogProps) {
  const { t } = useTranslation();
  const open = useAppStore((s) => s.ui.embeddingAnalyticsOpen);
  const setOpen = useAppStore((s) => s.setEmbeddingAnalyticsOpen);
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);
  const setLayerStyle = useAppStore((s) => s.setLayerStyle);
  const layers = useLayersWhen(open);

  const vectorLayers = useMemo(
    () => layers.filter((l) => Boolean(l.geojson && l.geojson.features.length > 0)),
    [layers],
  );

  const [mode, setMode] = useState<"similarity" | "few-shot" | "multiclass">("similarity");
  const [layerId, setLayerId] = useState<string>("");
  const [sourceKind, setSourceKind] = useState<"array-field" | "numeric-fields">("numeric-fields");
  const [arrayField, setArrayField] = useState<string>("");
  const [queryIdx, setQueryIdx] = useState<number>(0);
  const [topK, setTopK] = useState<string>("15");
  const [minSim, setMinSim] = useState<string>("0");
  const [positiveSet, setPositiveSet] = useState<Set<number>>(() => new Set([0]));
  const [negativeSet, setNegativeSet] = useState<Set<number>>(() => new Set());
  const [candidateFilter, setCandidateFilter] = useState<string>("");
  const [labelField, setLabelField] = useState<string>("");
  const [temperature, setTemperature] = useState<string>("0.2");
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [simResult, setSimResult] = useState<SimilarityWorkflowResult | null>(null);
  const [fewShotResult, setFewShotResult] = useState<FewShotBinaryWorkflowResult | null>(null);
  const [multiResult, setMultiResult] = useState<MultiClassWorkflowResult | null>(null);
  const wasOpenRef = useRef(false);
  const prevLayerIdRef = useRef<string>("");

  // Clear transient notices only when the dialog transitions from closed to open,
  // not when adding a result layer changes the store's layer array.
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) return;
    if (justOpened) {
      setError(null);
      setStatusNotice(null);
    }
    if (vectorLayers.length > 0) {
      setLayerId((prev) => (vectorLayers.some((l) => l.id === prev) ? prev : vectorLayers[0].id));
    }
  }, [open, vectorLayers]);

  const activeLayer = vectorLayers.find((l) => l.id === layerId) ?? vectorLayers[0];
  const features = useMemo(() => activeLayer?.geojson?.features ?? [], [activeLayer]);
  const detected = useMemo(() => detectEmbeddingSources(features), [features]);

  useEffect(() => {
    if (!open || !activeLayer?.id) return;
    if (detected.arrayFields.length > 0) {
      setSourceKind("array-field");
      setArrayField((prev) =>
        detected.arrayFields.includes(prev) ? prev : detected.arrayFields[0],
      );
    } else {
      setSourceKind("numeric-fields");
      setArrayField("");
    }
    setLabelField((prev) =>
      detected.labelFields.includes(prev) ? prev : (detected.labelFields[0] ?? ""),
    );
    setSimResult(null);
    setFewShotResult(null);
    setMultiResult(null);
  }, [open, activeLayer?.id, detected]);

  const embeddingSource: EmbeddingSourceSpec | null = useMemo(() => {
    if (sourceKind === "array-field" && arrayField) {
      return { kind: "array-field", field: arrayField };
    }
    if (detected.numericFields.length >= 2) {
      return { kind: "numeric-fields", fields: detected.numericFields };
    }
    return null;
  }, [sourceKind, arrayField, detected.numericFields]);

  const candidates = useMemo(
    () => (embeddingSource ? extractFeatureEmbeddings(features, embeddingSource) : []),
    [features, embeddingSource],
  );

  // Keep queryIdx and initial few-shot training samples aligned with actual valid
  // candidate feature indices, scoped to the active layer and strictly disjoint.
  useEffect(() => {
    if (!open || !activeLayer) return;
    const activeId = activeLayer.id;
    const layerChanged = prevLayerIdRef.current !== activeId;
    prevLayerIdRef.current = activeId;

    const validOrder = candidates
      .map((c) => c.metadata?.featureIndex)
      .filter((idx): idx is number => typeof idx === "number");
    const validIndices = new Set(validOrder);
    const firstValid = validOrder[0] ?? 0;

    setQueryIdx((prev) => (!layerChanged && validIndices.has(prev) ? prev : firstValid));
    if (layerChanged) {
      setCandidateFilter("");
      const nextPos = new Set<number>();
      const nextNeg = new Set<number>();
      if (validOrder.length > 0) nextPos.add(validOrder[0]);
      if (validOrder.length > 1) nextNeg.add(validOrder[1]);
      setPositiveSet(nextPos);
      setNegativeSet(nextNeg);
      return;
    }

    // Reconcile both buckets together so positiveSet and negativeSet stay strictly disjoint.
    const keptPos = new Set([...positiveSet].filter((idx) => validIndices.has(idx)));
    const keptNeg = new Set(
      [...negativeSet].filter((idx) => validIndices.has(idx) && !keptPos.has(idx)),
    );
    if (keptPos.size === 0) {
      const seedPos = validOrder.find((idx) => !keptNeg.has(idx));
      if (seedPos !== undefined) keptPos.add(seedPos);
    }
    if (keptNeg.size === 0) {
      const seedNeg = validOrder.find((idx) => !keptPos.has(idx));
      if (seedNeg !== undefined) keptNeg.add(seedNeg);
    }
    const setsEqual = (a: Set<number>, b: Set<number>) =>
      a.size === b.size && [...a].every((v) => b.has(v));
    if (!setsEqual(keptPos, positiveSet)) setPositiveSet(keptPos);
    if (!setsEqual(keptNeg, negativeSet)) setNegativeSet(keptNeg);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reconcile only on layer or candidate list changes while open
  }, [open, activeLayer?.id, candidates]);

  const filteredCandidates = useMemo(() => {
    const q = candidateFilter.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) => {
      const label = (c.metadata?.displayLabel ?? c.id).toLowerCase();
      return label.includes(q) || String(c.metadata?.featureIndex ?? "").includes(q);
    });
  }, [candidates, candidateFilter]);

  // Keep queryIdx synchronized with visible filtered options so the select box
  // and handleRun always agree when the user filters candidates.
  useEffect(() => {
    if (!open || filteredCandidates.length === 0) return;
    const visible = filteredCandidates.slice(0, 200);
    if (!visible.some((c) => c.metadata?.featureIndex === queryIdx)) {
      const firstIdx = visible[0]?.metadata?.featureIndex;
      if (typeof firstIdx === "number") setQueryIdx(firstIdx);
    }
  }, [open, filteredCandidates, queryIdx]);

  const toggleSample = (idx: number, bucket: "pos" | "neg") => {
    if (bucket === "pos") {
      setPositiveSet((prev) => {
        const next = new Set(prev);
        if (next.has(idx)) next.delete(idx);
        else next.add(idx);
        return next;
      });
      setNegativeSet((prev) => {
        const next = new Set(prev);
        next.delete(idx);
        return next;
      });
    } else {
      setNegativeSet((prev) => {
        const next = new Set(prev);
        if (next.has(idx)) next.delete(idx);
        else next.add(idx);
        return next;
      });
      setPositiveSet((prev) => {
        const next = new Set(prev);
        next.delete(idx);
        return next;
      });
    }
  };

  const handleRun = () => {
    setError(null);
    setStatusNotice(null);
    if (!embeddingSource || candidates.length === 0) {
      setError(t("embeddingAnalytics.errorNoEmbeddings"));
      return;
    }
    try {
      if (mode === "similarity") {
        const res = runSimilaritySearch(features, embeddingSource, queryIdx, {
          topK: Math.max(1, Math.round(Number(topK) || 15)),
          minSimilarity: Number.isFinite(Number(minSim)) ? Number(minSim) : -1,
        });
        setSimResult(res);
        setFewShotResult(null);
        setMultiResult(null);
      } else if (mode === "few-shot") {
        const res = runFewShotBinaryWorkflow(features, embeddingSource, positiveSet, negativeSet);
        setFewShotResult(res);
        setSimResult(null);
        setMultiResult(null);
      } else {
        if (!labelField) {
          setError(t("embeddingAnalytics.errorNoLabelField"));
          return;
        }
        const res = runMultiClassPrototypeWorkflow(
          features,
          embeddingSource,
          labelField,
          Math.max(0.01, Number(temperature) || 0.2),
        );
        setMultiResult(res);
        setSimResult(null);
        setFewShotResult(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const addOutputToMap = () => {
    if (!activeLayer) return;
    if (simResult && simResult.outputLayer.features.length > 0) {
      const id = addGeoJsonLayer(
        t("embeddingAnalytics.similarLayerName", { name: activeLayer.name }),
        simResult.outputLayer,
      );
      setLayerStyle(id, {
        vectorStyleMode: "expression",
        vectorStyleExpression: JSON.stringify([
          "interpolate",
          ["linear"],
          ["get", "similarity_score"],
          0,
          "#94a3b8",
          0.5,
          "#38bdf8",
          1,
          "#2563eb",
        ]),
      });
      markLayerAsProcessingOutput(id);
      setStatusNotice(
        t("embeddingAnalytics.layerAdded", { count: simResult.outputLayer.features.length }),
      );
    } else if (fewShotResult && fewShotResult.outputLayer.features.length > 0) {
      const id = addGeoJsonLayer(
        t("embeddingAnalytics.fewShotLayerName", { name: activeLayer.name }),
        fewShotResult.outputLayer,
      );
      setLayerStyle(id, {
        vectorStyleMode: "expression",
        vectorStyleExpression: JSON.stringify([
          "match",
          ["get", "few_shot_class"],
          "positive",
          "#10b981",
          "negative",
          "#64748b",
          "#94a3b8",
        ]),
      });
      markLayerAsProcessingOutput(id);
      setStatusNotice(
        t("embeddingAnalytics.layerAdded", { count: fewShotResult.outputLayer.features.length }),
      );
    } else if (multiResult && multiResult.outputLayer.features.length > 0) {
      const id = addGeoJsonLayer(
        t("embeddingAnalytics.classifiedLayerName", { name: activeLayer.name }),
        multiResult.outputLayer,
      );
      const labels = Object.keys(multiResult.classCounts);
      const matchExpr: unknown[] = ["match", ["get", "predicted_class"]];
      labels.forEach((lbl, idx) => {
        matchExpr.push(lbl, MULTI_CLASS_PALETTE[idx % MULTI_CLASS_PALETTE.length]);
      });
      matchExpr.push("#94a3b8");
      setLayerStyle(id, {
        vectorStyleMode: "expression",
        vectorStyleExpression: JSON.stringify(matchExpr),
      });
      markLayerAsProcessingOutput(id);
      setStatusNotice(
        t("embeddingAnalytics.layerAdded", { count: multiResult.outputLayer.features.length }),
      );
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" />
            {t("embeddingAnalytics.title")}
          </DialogTitle>
          <DialogDescription>{t("embeddingAnalytics.description")}</DialogDescription>
        </DialogHeader>

        {vectorLayers.length === 0 ? (
          <p className="py-4 text-sm text-muted-foreground">
            {t("embeddingAnalytics.emptyLayers")}
          </p>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="emb-layer">{t("embeddingAnalytics.layer")}</Label>
                <Select
                  id="emb-layer"
                  value={activeLayer?.id ?? ""}
                  onChange={(e) => setLayerId(e.target.value)}
                >
                  {vectorLayers.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="emb-mode">{t("embeddingAnalytics.mode")}</Label>
                <Select
                  id="emb-mode"
                  value={mode}
                  onChange={(e) => {
                    setMode(e.target.value as "similarity" | "few-shot" | "multiclass");
                    setSimResult(null);
                    setFewShotResult(null);
                    setMultiResult(null);
                    setStatusNotice(null);
                  }}
                >
                  <option value="similarity">{t("embeddingAnalytics.modeSimilarity")}</option>
                  <option value="few-shot">{t("embeddingAnalytics.modeFewShot")}</option>
                  <option value="multiclass">{t("embeddingAnalytics.modeMultiClass")}</option>
                </Select>
              </div>
            </div>

            {detected.arrayFields.length > 0 && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="emb-source-kind">{t("embeddingAnalytics.vectorSource")}</Label>
                  <Select
                    id="emb-source-kind"
                    value={sourceKind}
                    onChange={(e) =>
                      setSourceKind(e.target.value as "array-field" | "numeric-fields")
                    }
                  >
                    <option value="array-field">{t("embeddingAnalytics.sourceArrayField")}</option>
                    <option value="numeric-fields" disabled={detected.numericFields.length < 2}>
                      {t("embeddingAnalytics.sourceNumericFields", {
                        count: detected.numericFields.length,
                      })}
                    </option>
                  </Select>
                </div>
                {sourceKind === "array-field" && (
                  <div className="space-y-1.5">
                    <Label htmlFor="emb-array-field">
                      {t("embeddingAnalytics.embeddingField")}
                    </Label>
                    <Select
                      id="emb-array-field"
                      value={arrayField}
                      onChange={(e) => setArrayField(e.target.value)}
                    >
                      {detected.arrayFields.map((f) => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
              </div>
            )}

            <p className="text-xs text-muted-foreground">
              {t("embeddingAnalytics.vectorSummary", {
                count: candidates.length,
                dims: candidates[0]?.vector.length ?? 0,
              })}
            </p>

            {mode === "similarity" && (
              <div className="space-y-2">
                {(candidates.length > 200 || candidateFilter.length > 0) && (
                  <Input
                    type="search"
                    value={candidateFilter}
                    onChange={(e) => setCandidateFilter(e.target.value)}
                    placeholder={t("embeddingAnalytics.filterCandidates")}
                    aria-label={t("embeddingAnalytics.filterCandidates")}
                    className="h-8 text-xs"
                  />
                )}
                <div className="grid grid-cols-3 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="emb-query-feature">
                      {t("embeddingAnalytics.queryFeature")}
                    </Label>
                    <Select
                      id="emb-query-feature"
                      value={String(queryIdx)}
                      onChange={(e) => setQueryIdx(Number(e.target.value))}
                    >
                      {filteredCandidates.slice(0, 200).map((c) => (
                        <option key={c.id} value={c.metadata?.featureIndex ?? 0}>
                          {c.metadata?.displayLabel ?? c.id}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="emb-topk">{t("embeddingAnalytics.topK")}</Label>
                    <Input
                      id="emb-topk"
                      type="number"
                      min="1"
                      max="200"
                      value={topK}
                      onChange={(e) => setTopK(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="emb-min-sim">{t("embeddingAnalytics.minSimilarity")}</Label>
                    <Input
                      id="emb-min-sim"
                      type="number"
                      step="0.05"
                      min="-1"
                      max="1"
                      value={minSim}
                      onChange={(e) => setMinSim(e.target.value)}
                    />
                  </div>
                </div>
              </div>
            )}

            {mode === "few-shot" && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label>{t("embeddingAnalytics.trainingSamples")}</Label>
                  {(candidates.length > 60 || candidateFilter.length > 0) && (
                    <Input
                      type="search"
                      value={candidateFilter}
                      onChange={(e) => setCandidateFilter(e.target.value)}
                      placeholder={t("embeddingAnalytics.filterCandidates")}
                      aria-label={t("embeddingAnalytics.filterCandidates")}
                      className="h-7 w-44 text-xs"
                    />
                  )}
                </div>
                <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2 text-xs">
                  {filteredCandidates.slice(0, 60).map((cand) => {
                    const idx = cand.metadata?.featureIndex ?? 0;
                    const isPos = positiveSet.has(idx);
                    const isNeg = negativeSet.has(idx);
                    return (
                      <div key={cand.id} className="flex items-center justify-between gap-2 py-0.5">
                        <span className="truncate">{cand.metadata?.displayLabel ?? cand.id}</span>
                        <div className="flex shrink-0 gap-1">
                          <Button
                            type="button"
                            size="sm"
                            variant={isPos ? "default" : "outline"}
                            className="h-6 px-2 text-[11px]"
                            onClick={() => toggleSample(idx, "pos")}
                          >
                            +
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={isNeg ? "destructive" : "outline"}
                            className="h-6 px-2 text-[11px]"
                            onClick={() => toggleSample(idx, "neg")}
                          >
                            −
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {t("embeddingAnalytics.sampleCounts", {
                    pos: positiveSet.size,
                    neg: negativeSet.size,
                  })}
                </p>
              </div>
            )}

            {mode === "multiclass" && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="emb-label-field">{t("embeddingAnalytics.labelField")}</Label>
                  <Select
                    id="emb-label-field"
                    value={labelField}
                    onChange={(e) => setLabelField(e.target.value)}
                  >
                    {detected.labelFields.map((f) => (
                      <option key={f} value={f}>
                        {f}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="emb-temp">{t("embeddingAnalytics.temperature")}</Label>
                  <Input
                    id="emb-temp"
                    type="number"
                    step="0.05"
                    min="0.01"
                    max="2"
                    value={temperature}
                    onChange={(e) => setTemperature(e.target.value)}
                  />
                </div>
              </div>
            )}

            {error && (
              <p role="alert" className="rounded-md bg-destructive/10 p-2 text-xs text-destructive">
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <Button type="button" onClick={handleRun} disabled={!embeddingSource}>
                <Play className="me-1.5 h-3.5 w-3.5" />
                {t("embeddingAnalytics.run")}
              </Button>
            </div>

            {simResult && (
              <div className="space-y-2 rounded-md border p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium">
                    {t("embeddingAnalytics.matchesFound", { count: simResult.matches.length })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={simResult.outputLayer.features.length === 0}
                    onClick={addOutputToMap}
                  >
                    <Layers className="me-1.5 h-3.5 w-3.5" />
                    {t("embeddingAnalytics.addLayer")}
                  </Button>
                </div>
                <ul className="max-h-40 space-y-1 overflow-y-auto">
                  {simResult.matches.slice(0, 15).map((m) => (
                    <li
                      key={m.id}
                      className="flex items-center justify-between rounded bg-muted/40 px-2 py-1"
                    >
                      <span className="truncate">{m.metadata?.displayLabel ?? m.id}</span>
                      <div className="flex items-center gap-2">
                        <span className="font-mono">{m.score.toFixed(3)}</span>
                        {m.coordinates && (
                          <button
                            type="button"
                            aria-label={t("embeddingAnalytics.flyToMatch")}
                            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                            onClick={() =>
                              mapControllerRef.current?.flyTo({
                                center: [m.coordinates![0], m.coordinates![1]],
                              })
                            }
                          >
                            <MapPin className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {fewShotResult && (
              <div className="space-y-2 rounded-md border p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium">
                    {t("embeddingAnalytics.fewShotSummary", {
                      pos: fewShotResult.predictedPositives,
                      neg: fewShotResult.predictedNegatives,
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={fewShotResult.outputLayer.features.length === 0}
                    onClick={addOutputToMap}
                  >
                    <Layers className="me-1.5 h-3.5 w-3.5" />
                    {t("embeddingAnalytics.addLayer")}
                  </Button>
                </div>
              </div>
            )}

            {multiResult && (
              <div className="space-y-2 rounded-md border p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium">
                    {t("embeddingAnalytics.multiClassSummary", {
                      count: multiResult.totalScored,
                      confidence: Math.round(multiResult.meanConfidence * 100),
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={multiResult.outputLayer.features.length === 0}
                    onClick={addOutputToMap}
                  >
                    <Layers className="me-1.5 h-3.5 w-3.5" />
                    {t("embeddingAnalytics.addLayer")}
                  </Button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(multiResult.classCounts).map(([label, count]) => (
                    <span
                      key={label}
                      className="rounded bg-muted px-2 py-0.5 font-mono text-[11px]"
                    >
                      {label}: {count}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {statusNotice && (
              <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">
                {statusNotice}
              </p>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
