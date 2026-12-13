import {
  styleValue,
  useAppStore,
  type BivariateClassificationMethod,
  type BivariateGridSize,
  type BivariatePaletteId,
  type GeoLibreLayer,
} from "@geolibre/core";
import { sourceId as mapLibreSourceId } from "@geolibre/map";
import { Button, Label, Select } from "@geolibre/ui";
import { Grid2x2, Layers, Route, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  applyValueByAlphaToFeatures,
  BIVARIATE_PALETTE_OPTIONS,
  buildBivariateStyleApplication,
  buildOdFlowArcsFromFeatures,
  buildValueByAlphaSummary,
  compileLayerSymbolStackPreset,
  readPersistedBivariate,
  svgToDataUrl,
  SYMBOL_STACK_PRESET_OPTIONS,
  type SymbolStackPresetId,
} from "./bivariate-helpers";

interface BivariateCartographySectionProps {
  layer: GeoLibreLayer;
  numericPropertyOptions: string[];
}

/**
 * Advanced cartography controls in the Vector Style panel:
 * - Bivariate choropleth (3x3 / 4x4) with live SVG legend preview
 * - Value-by-alpha opacity modulation
 * - Multi-layer symbol stack presets
 * - Origin-Destination (OD) curved flow arc generator
 */
export function BivariateCartographySection({
  layer,
  numericPropertyOptions,
}: BivariateCartographySectionProps) {
  const { t } = useTranslation();
  const setLayerStyle = useAppStore((s) => s.setLayerStyle);
  const updateLayer = useAppStore((s) => s.updateLayer);
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);

  const persisted = useMemo(() => readPersistedBivariate(layer), [layer]);
  const [xField, setXField] = useState<string>(
    () => persisted?.xField ?? numericPropertyOptions[0] ?? "",
  );
  const [yField, setYField] = useState<string>(
    () => persisted?.yField ?? numericPropertyOptions[1] ?? numericPropertyOptions[0] ?? "",
  );
  const [gridSize, setGridSize] = useState<BivariateGridSize>(() => persisted?.gridSize ?? 3);
  const [palette, setPalette] = useState<BivariatePaletteId>(
    () => persisted?.palette ?? "stevens-pink-blue",
  );
  const [method, setMethod] = useState<BivariateClassificationMethod>(
    () => persisted?.method ?? "quantile",
  );
  const [alphaField, setAlphaField] = useState<string>(() => numericPropertyOptions[1] ?? "");
  const [stackPreset, setStackPreset] = useState<SymbolStackPresetId>("casing-stroke");
  const [showAdvancedTools, setShowAdvancedTools] = useState(false);

  // OD Flow arc fields (auto-seed when >= 4 numeric fields exist)
  const [originLng, setOriginLng] = useState<string>(() => numericPropertyOptions[0] ?? "");
  const [originLat, setOriginLat] = useState<string>(() => numericPropertyOptions[1] ?? "");
  const [destLng, setDestLng] = useState<string>(() => numericPropertyOptions[2] ?? "");
  const [destLat, setDestLat] = useState<string>(() => numericPropertyOptions[3] ?? "");
  const [flowWeight, setFlowWeight] = useState<string>(() => numericPropertyOptions[4] ?? "");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const prevLayerIdRef = useRef<string>(layer.id);
  const latestLayerRef = useRef(layer);
  latestLayerRef.current = layer;
  const latestNumericOptionsRef = useRef(numericPropertyOptions);
  latestNumericOptionsRef.current = numericPropertyOptions;

  // Reset drafts and status notice ONLY when switching to a different layer,
  // never when applying a style/metadata update to the current layer.
  useEffect(() => {
    if (prevLayerIdRef.current === layer.id) return;
    prevLayerIdRef.current = layer.id;
    const opts = latestNumericOptionsRef.current;
    const next = readPersistedBivariate(latestLayerRef.current);
    setXField(next?.xField ?? opts[0] ?? "");
    setYField(next?.yField ?? opts[1] ?? opts[0] ?? "");
    setGridSize(next?.gridSize ?? 3);
    setPalette(next?.palette ?? "stevens-pink-blue");
    setMethod(next?.method ?? "quantile");
    setAlphaField(opts[1] ?? opts[0] ?? "");
    setOriginLng(opts[0] ?? "");
    setOriginLat(opts[1] ?? "");
    setDestLng(opts[2] ?? "");
    setDestLat(opts[3] ?? "");
    setFlowWeight(opts[4] ?? "");
    setStatusMessage(null);
  }, [layer.id]);

  const features = useMemo(() => layer.geojson?.features ?? [], [layer.geojson]);

  const bivariatePreview = useMemo(() => {
    if (!xField || !yField || features.length === 0) return null;
    return buildBivariateStyleApplication(features, {
      xField,
      yField,
      gridSize,
      palette,
      method,
      xLabel: xField,
      yLabel: yField,
    });
  }, [features, xField, yField, gridSize, palette, method]);

  const valueByAlphaSummary = useMemo(() => {
    if (!xField || !alphaField || features.length === 0) return null;
    return buildValueByAlphaSummary(features, xField, alphaField);
  }, [features, xField, alphaField]);

  const handleApplyBivariate = () => {
    if (!bivariatePreview) return;
    setLayerStyle(layer.id, bivariatePreview.stylePatch);
    updateLayer(layer.id, {
      metadata: {
        ...layer.metadata,
        bivariateChoropleth: bivariatePreview.metadata,
      },
    });
    setStatusMessage(
      t("style.bivariate.appliedSummary", {
        count: bivariatePreview.validCount,
      }),
    );
  };

  const handleClearBivariate = () => {
    const nextMeta = { ...layer.metadata };
    delete nextMeta.bivariateChoropleth;
    updateLayer(layer.id, { metadata: nextMeta });
    const currentMode = styleValue(layer.style, "vectorStyleMode");
    const currentExpr = styleValue(layer.style, "vectorStyleExpression");
    const matchesSavedBivariate =
      currentMode === "expression" &&
      (!persisted?.expression || currentExpr === persisted.expression);
    if (matchesSavedBivariate) {
      setLayerStyle(layer.id, {
        vectorStyleMode: "single",
        vectorStyleExpression: "",
      });
    }
    setStatusMessage(null);
  };

  const handleApplyValueByAlpha = () => {
    if (!xField || !alphaField || features.length === 0) return;
    const applied = applyValueByAlphaToFeatures(features, xField, alphaField);
    if (applied.validCount === 0) return;
    updateLayer(layer.id, { geojson: applied.geojson });
    setLayerStyle(layer.id, { simpleStyleEnabled: true });
    setStatusMessage(
      t("style.bivariate.valueByAlphaApplied", {
        count: applied.validCount,
      }),
    );
  };

  const availableStackPresets = useMemo(() => {
    let hasPolygon = false;
    let hasLine = false;
    const scanGeometry = (geom: GeoJSON.Geometry | null | undefined): void => {
      if (!geom || (hasPolygon && hasLine)) return;
      if (geom.type === "Polygon" || geom.type === "MultiPolygon") hasPolygon = true;
      else if (geom.type === "LineString" || geom.type === "MultiLineString") hasLine = true;
      else if (geom.type === "GeometryCollection") {
        for (const child of geom.geometries) scanGeometry(child);
      }
    };
    for (const f of features) {
      scanGeometry(f.geometry);
      if (hasPolygon && hasLine) break;
    }
    return SYMBOL_STACK_PRESET_OPTIONS.filter((opt) =>
      opt.id === "fill-hatch" ? hasPolygon : hasPolygon || hasLine,
    );
  }, [features]);

  const effectiveStackPreset: SymbolStackPresetId | null = availableStackPresets.some(
    (p) => p.id === stackPreset,
  )
    ? stackPreset
    : (availableStackPresets[0]?.id ?? null);

  const handleApplySymbolStack = () => {
    if (!effectiveStackPreset) return;
    const accent = styleValue(layer.style, "fillColor") || "#3b82f6";
    const compiled = compileLayerSymbolStackPreset(
      layer.id,
      mapLibreSourceId(layer.id),
      effectiveStackPreset,
      accent,
    );
    setLayerStyle(layer.id, compiled.stylePatch);
    updateLayer(layer.id, {
      metadata: {
        ...layer.metadata,
        symbolStack: compiled.layers,
      },
    });
    setStatusMessage(
      t("style.bivariate.symbolStackApplied", {
        count: compiled.layers.length,
      }),
    );
  };

  const handleGenerateOdFlows = () => {
    if (!originLng || !originLat || !destLng || !destLat) return;
    const fc = buildOdFlowArcsFromFeatures(features, {
      originLng,
      originLat,
      destLng,
      destLat,
      ...(flowWeight ? { weightField: flowWeight } : {}),
    });
    if (fc.features.length === 0) {
      setStatusMessage(t("style.bivariate.odNoValidFlows"));
      return;
    }
    const odLayerId = addGeoJsonLayer(
      t("style.bivariate.odFlowsLayerName", { name: layer.name }),
      fc,
    );
    setLayerStyle(odLayerId, { simpleStyleEnabled: true });
    setStatusMessage(
      t("style.bivariate.odFlowsCreated", {
        count: fc.features.length,
      }),
    );
  };

  if (numericPropertyOptions.length < 2) return null;

  return (
    <div className="space-y-3" data-testid="bivariate-cartography-section">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-sm font-semibold">
          <Grid2x2 className="h-3.5 w-3.5 text-muted-foreground" />
          {t("style.bivariate.heading")}
        </span>
        {persisted && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={handleClearBivariate}
          >
            {t("style.bivariate.clear")}
          </Button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <Label htmlFor={`biv-x-${layer.id}`} className="text-xs">
            {t("style.bivariate.xField")}
          </Label>
          <Select
            id={`biv-x-${layer.id}`}
            value={xField}
            onChange={(e) => setXField(e.target.value)}
          >
            {numericPropertyOptions.map((prop) => (
              <option key={prop} value={prop}>
                {prop}
              </option>
            ))}
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`biv-y-${layer.id}`} className="text-xs">
            {t("style.bivariate.yField")}
          </Label>
          <Select
            id={`biv-y-${layer.id}`}
            value={yField}
            onChange={(e) => setYField(e.target.value)}
          >
            {numericPropertyOptions.map((prop) => (
              <option key={prop} value={prop}>
                {prop}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <Label htmlFor={`biv-grid-${layer.id}`} className="text-xs">
            {t("style.bivariate.gridSize")}
          </Label>
          <Select
            id={`biv-grid-${layer.id}`}
            value={String(gridSize)}
            onChange={(e) => setGridSize(Number(e.target.value) === 4 ? 4 : 3)}
          >
            <option value="3">3×3</option>
            <option value="4">4×4</option>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`biv-method-${layer.id}`} className="text-xs">
            {t("style.bivariate.method")}
          </Label>
          <Select
            id={`biv-method-${layer.id}`}
            value={method}
            onChange={(e) => setMethod(e.target.value as BivariateClassificationMethod)}
          >
            <option value="quantile">{t("style.bivariate.methodQuantile")}</option>
            <option value="equal-interval">{t("style.bivariate.methodEqualInterval")}</option>
          </Select>
        </div>
      </div>

      {gridSize === 3 && (
        <div className="space-y-1">
          <Label htmlFor={`biv-palette-${layer.id}`} className="text-xs">
            {t("style.bivariate.palette")}
          </Label>
          <Select
            id={`biv-palette-${layer.id}`}
            value={palette}
            onChange={(e) => setPalette(e.target.value as BivariatePaletteId)}
          >
            {BIVARIATE_PALETTE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {t(opt.labelKey)}
              </option>
            ))}
          </Select>
        </div>
      )}

      {bivariatePreview && (
        <div className="flex flex-col items-center gap-1.5 rounded-md border bg-muted/30 p-2">
          <img
            src={svgToDataUrl(bivariatePreview.legendSvg)}
            alt={t("style.bivariate.legendPreviewAlt", { x: xField, y: yField })}
            className="h-28 w-28 object-contain"
          />
          <span className="text-[11px] text-muted-foreground">
            {t("style.bivariate.classifiedCount", {
              valid: bivariatePreview.validCount,
              total: features.length,
            })}
          </span>
        </div>
      )}

      <Button
        type="button"
        size="sm"
        className="w-full"
        disabled={!bivariatePreview}
        onClick={handleApplyBivariate}
      >
        {t("style.bivariate.apply")}
      </Button>

      <button
        type="button"
        onClick={() => setShowAdvancedTools((v) => !v)}
        className="flex w-full items-center justify-between rounded-md border border-dashed px-2.5 py-1.5 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
      >
        <span className="flex items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5" />
          {t("style.bivariate.moreCartography")}
        </span>
        <span>{showAdvancedTools ? "−" : "+"}</span>
      </button>

      {showAdvancedTools && (
        <div className="space-y-3 rounded-md border p-2.5">
          <div className="space-y-1.5">
            <Label htmlFor={`vba-field-${layer.id}`} className="text-xs">
              {t("style.bivariate.valueByAlphaField")}
            </Label>
            <div className="flex gap-1.5">
              <Select
                id={`vba-field-${layer.id}`}
                value={alphaField}
                onChange={(e) => setAlphaField(e.target.value)}
                className="flex-1"
              >
                {numericPropertyOptions.map((prop) => (
                  <option key={prop} value={prop}>
                    {prop}
                  </option>
                ))}
              </Select>
              <Button type="button" size="sm" variant="outline" onClick={handleApplyValueByAlpha}>
                {t("style.bivariate.applyAction")}
              </Button>
            </div>
            {valueByAlphaSummary && (
              <p className="text-[11px] text-muted-foreground">
                {t("style.bivariate.valueByAlphaRange", {
                  min: Math.round(valueByAlphaSummary.minOpacity * 100),
                  max: Math.round(valueByAlphaSummary.maxOpacity * 100),
                })}
              </p>
            )}
          </div>

          {availableStackPresets.length > 0 && (
            <div className="space-y-1.5">
              <Label
                htmlFor={`stack-preset-${layer.id}`}
                className="flex items-center gap-1 text-xs"
              >
                <Layers className="h-3 w-3" />
                {t("style.bivariate.symbolStack")}
              </Label>
              <div className="flex gap-1.5">
                <Select
                  id={`stack-preset-${layer.id}`}
                  value={effectiveStackPreset ?? ""}
                  onChange={(e) => setStackPreset(e.target.value as SymbolStackPresetId)}
                  className="flex-1"
                >
                  {availableStackPresets.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {t(opt.labelKey)}
                    </option>
                  ))}
                </Select>
                <Button type="button" size="sm" variant="outline" onClick={handleApplySymbolStack}>
                  {t("style.bivariate.applyAction")}
                </Button>
              </div>
            </div>
          )}

          {numericPropertyOptions.length >= 4 && (
            <div className="space-y-1.5 border-t pt-2">
              <span className="flex items-center gap-1 text-xs font-medium">
                <Route className="h-3 w-3" />
                {t("style.bivariate.odFlowsHeading")}
              </span>
              <div className="grid grid-cols-2 gap-1.5">
                <Select
                  aria-label={t("style.bivariate.originLng")}
                  value={originLng}
                  onChange={(e) => setOriginLng(e.target.value)}
                >
                  {numericPropertyOptions.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </Select>
                <Select
                  aria-label={t("style.bivariate.originLat")}
                  value={originLat}
                  onChange={(e) => setOriginLat(e.target.value)}
                >
                  {numericPropertyOptions.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </Select>
                <Select
                  aria-label={t("style.bivariate.destLng")}
                  value={destLng}
                  onChange={(e) => setDestLng(e.target.value)}
                >
                  {numericPropertyOptions.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </Select>
                <Select
                  aria-label={t("style.bivariate.destLat")}
                  value={destLat}
                  onChange={(e) => setDestLat(e.target.value)}
                >
                  {numericPropertyOptions.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </Select>
              </div>
              <Select
                aria-label={t("style.bivariate.weightField")}
                value={flowWeight}
                onChange={(e) => setFlowWeight(e.target.value)}
              >
                <option value="">{t("style.bivariate.uniformWeight")}</option>
                {numericPropertyOptions.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </Select>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="w-full"
                onClick={handleGenerateOdFlows}
              >
                {t("style.bivariate.generateOdArcs")}
              </Button>
            </div>
          )}
        </div>
      )}

      {statusMessage && (
        <p role="status" className="text-xs text-muted-foreground">
          {statusMessage}
        </p>
      )}
    </div>
  );
}
