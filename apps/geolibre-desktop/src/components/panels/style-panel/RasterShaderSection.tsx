import { useAppStore, type GeoLibreLayer } from "@geolibre/core";
import {
  detectRasterGpuBackendAsync,
  parseBandMathExpression,
  spectralIndexFormula,
  type ContrastStretchMode,
  type RasterGpuBackend,
  type RasterShaderSpec,
  type SpectralIndexPreset,
} from "@geolibre/map";
import { Button, Input, Label, Select, Separator } from "@geolibre/ui";
import { Cpu } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

const SPECTRAL_PRESETS = [
  { value: "ndvi", labelKey: "style.rasterShader.presets.ndvi", bands: [4, 3] },
  { value: "ndwi", labelKey: "style.rasterShader.presets.ndwi", bands: [2, 4] },
  { value: "nbr", labelKey: "style.rasterShader.presets.nbr", bands: [4, 7] },
  { value: "evi", labelKey: "style.rasterShader.presets.evi", bands: [4, 3, 1] },
  { value: "savi", labelKey: "style.rasterShader.presets.savi", bands: [4, 3] },
  { value: "ndsi", labelKey: "style.rasterShader.presets.ndsi", bands: [2, 6] },
  { value: "ndbi", labelKey: "style.rasterShader.presets.ndbi", bands: [6, 4] },
] as const satisfies readonly {
  readonly value: SpectralIndexPreset;
  readonly labelKey: string;
  readonly bands: readonly number[];
}[];

interface RasterShaderSectionProps {
  layer: GeoLibreLayer;
}

/**
 * GPU/CPU raster shader controls for COG / raster layers: spectral index
 * presets (NDVI, NDWI, NBR, EVI, SAVI, NDSI, NDBI) and custom band-math
 * expressions persisted on `layer.metadata.rasterShaderSpec` and executed via
 * `RasterShaderRuntimeHost`.
 */
export function RasterShaderSection({ layer }: RasterShaderSectionProps) {
  const { t } = useTranslation();
  const updateLayer = useAppStore((s) => s.updateLayer);
  const existing = layer.metadata?.rasterShaderSpec as RasterShaderSpec | undefined;

  const [mode, setMode] = useState<"none" | "spectral-index" | "band-math">(() =>
    existing?.mode === "spectral-index" || existing?.mode === "band-math" ? existing.mode : "none",
  );
  const [preset, setPreset] = useState<SpectralIndexPreset>(() =>
    existing?.mode === "spectral-index" ? existing.preset : "ndvi",
  );
  const [bandsText, setBandsText] = useState<string>(() =>
    existing?.mode === "spectral-index" ? existing.bands.join(", ") : "4, 3",
  );
  const [expression, setExpression] = useState<string>(() =>
    existing?.mode === "band-math" ? existing.expression : "(b4 - b3) / (b4 + b3)",
  );
  const [minVal, setMinVal] = useState<string>(() =>
    existing && "min" in existing && typeof existing.min === "number" ? String(existing.min) : "-1",
  );
  const [maxVal, setMaxVal] = useState<string>(() =>
    existing && "max" in existing && typeof existing.max === "number" ? String(existing.max) : "1",
  );
  const [stretch, setStretch] = useState<ContrastStretchMode>(() =>
    existing && "stretch" in existing && existing.stretch ? existing.stretch : "linear",
  );
  const [backend, setBackend] = useState<RasterGpuBackend>("cpu");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void detectRasterGpuBackendAsync().then((detected) => {
      if (active) setBackend(detected);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const spec = layer.metadata?.rasterShaderSpec as RasterShaderSpec | undefined;
    setError(null);
    if (spec?.mode === "spectral-index") {
      setMode("spectral-index");
      setPreset(spec.preset);
      setBandsText(spec.bands.join(", "));
      setMinVal(String(spec.min ?? -1));
      setMaxVal(String(spec.max ?? 1));
      setStretch(spec.stretch ?? "linear");
    } else if (spec?.mode === "band-math") {
      setMode("band-math");
      setExpression(spec.expression);
      setMinVal(String(spec.min));
      setMaxVal(String(spec.max));
      setStretch(spec.stretch ?? "linear");
    } else {
      setMode("none");
    }
  }, [layer.id, layer.metadata?.rasterShaderSpec]);

  const handleApply = () => {
    setError(null);
    if (mode === "none") {
      const nextMeta = { ...layer.metadata };
      delete nextMeta.rasterShaderSpec;
      updateLayer(layer.id, { metadata: nextMeta });
      return;
    }

    const min = Number(minVal);
    const max = Number(maxVal);
    if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) {
      setError(t("style.rasterShader.invalidRange"));
      return;
    }

    let spec: RasterShaderSpec;
    if (mode === "spectral-index") {
      const bands = bandsText
        .split(/[,\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 16);
      if (bands.length < 2) {
        setError(t("style.rasterShader.invalidBands"));
        return;
      }
      try {
        parseBandMathExpression(spectralIndexFormula(preset, bands));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
      spec = {
        mode: "spectral-index",
        preset,
        bands,
        min,
        max,
        stretch,
        opacity: layer.opacity,
      };
    } else {
      const trimmed = expression.trim();
      try {
        parseBandMathExpression(trimmed);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
      spec = {
        mode: "band-math",
        expression: trimmed,
        min,
        max,
        stretch,
        opacity: layer.opacity,
      };
    }

    updateLayer(layer.id, {
      metadata: {
        ...layer.metadata,
        rasterShaderSpec: spec,
      },
    });
  };

  return (
    <div className="space-y-2.5">
      <Separator />
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold">
          <Cpu className="h-3.5 w-3.5 text-muted-foreground" />
          {t("style.rasterShader.heading")}
        </span>
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
          {backend}
        </span>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`raster-shader-mode-${layer.id}`} className="text-xs">
          {t("style.rasterShader.mode")}
        </Label>
        <Select
          id={`raster-shader-mode-${layer.id}`}
          value={mode}
          onChange={(e) => {
            setMode(e.target.value as "none" | "spectral-index" | "band-math");
            setError(null);
          }}
        >
          <option value="none">{t("style.rasterShader.modeNone")}</option>
          <option value="spectral-index">{t("style.rasterShader.modeSpectralIndex")}</option>
          <option value="band-math">{t("style.rasterShader.modeBandMath")}</option>
        </Select>
      </div>

      {mode === "spectral-index" && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor={`raster-shader-preset-${layer.id}`} className="text-xs">
              {t("style.rasterShader.preset")}
            </Label>
            <Select
              id={`raster-shader-preset-${layer.id}`}
              value={preset}
              onChange={(e) => {
                const next = e.target.value as SpectralIndexPreset;
                setPreset(next);
                const found = SPECTRAL_PRESETS.find((p) => p.value === next);
                if (found) setBandsText(found.bands.join(", "));
              }}
            >
              {SPECTRAL_PRESETS.map((item) => (
                <option key={item.value} value={item.value}>
                  {t(item.labelKey)}
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`raster-shader-bands-${layer.id}`} className="text-xs">
              {t("style.rasterShader.bands")}
            </Label>
            <Input
              id={`raster-shader-bands-${layer.id}`}
              value={bandsText}
              onChange={(e) => setBandsText(e.target.value)}
              placeholder="4, 3"
              className="h-8 text-xs font-mono"
            />
          </div>
        </>
      )}

      {mode === "band-math" && (
        <div className="space-y-1.5">
          <Label htmlFor={`raster-shader-expr-${layer.id}`} className="text-xs">
            {t("style.rasterShader.expression")}
          </Label>
          <Input
            id={`raster-shader-expr-${layer.id}`}
            value={expression}
            onChange={(e) => setExpression(e.target.value)}
            placeholder="(b4 - b3) / (b4 + b3)"
            className="h-8 text-xs font-mono"
          />
        </div>
      )}

      {mode !== "none" && (
        <div className="grid grid-cols-3 gap-2">
          <div className="space-y-1">
            <Label htmlFor={`raster-shader-min-${layer.id}`} className="text-[11px]">
              {t("style.rasterShader.min")}
            </Label>
            <Input
              id={`raster-shader-min-${layer.id}`}
              type="number"
              step="0.1"
              value={minVal}
              onChange={(e) => setMinVal(e.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`raster-shader-max-${layer.id}`} className="text-[11px]">
              {t("style.rasterShader.max")}
            </Label>
            <Input
              id={`raster-shader-max-${layer.id}`}
              type="number"
              step="0.1"
              value={maxVal}
              onChange={(e) => setMaxVal(e.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`raster-shader-stretch-${layer.id}`} className="text-[11px]">
              {t("style.rasterShader.stretch")}
            </Label>
            <Select
              id={`raster-shader-stretch-${layer.id}`}
              value={stretch}
              onChange={(e) => setStretch(e.target.value as ContrastStretchMode)}
              className="h-8 text-xs"
            >
              <option value="linear">{t("style.rasterShader.stretchLinear")}</option>
              <option value="gamma">{t("style.rasterShader.stretchGamma")}</option>
              <option value="sigmoidal">{t("style.rasterShader.stretchSigmoidal")}</option>
            </Select>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <Button type="button" size="sm" variant="secondary" className="w-full" onClick={handleApply}>
        {mode === "none" ? t("style.rasterShader.clear") : t("style.rasterShader.apply")}
      </Button>
    </div>
  );
}
