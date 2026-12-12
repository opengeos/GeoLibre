import { type GeoLibreLayer, interpolateColors, useAppStore } from "@geolibre/core";
import {
  RASTER_MAX_STORED_CLASSES,
  computeRasterBreaks,
  customColorsForRasterClassEdit,
  normalizeRasterClassOpacities,
  savedRasterSymbology,
} from "@geolibre/plugins/raster-symbology";
import {
  type RasterBandStats,
  type RasterClassificationMethod,
  type RasterSymbology,
  type PaletteLegendEntry,
} from "@geolibre/plugins";
import { colormapColors, warmColormapColors } from "@geolibre/plugins/colormap-colors";
import { getPaletteLegend } from "@geolibre/plugins/raster-palette";
import { getRasterBandStats } from "@geolibre/plugins/raster-symbology-texture";
import type { MapEngine } from "@geolibre/map";
import {
  Button,
  ColorField,
  type ColorRampOption,
  ColorRampSelect,
  Input,
  Label,
  Select,
  Separator,
} from "@geolibre/ui";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useColormapRamps } from "../../hooks/useColormapRamps";
import { formatLegendNumber, setLegendCustomEntry } from "../../lib/auto-legend";
import { savedRasterAttributeTable } from "../../lib/raster-attribute-table";
import {
  COLORMAP_OPTIONS,
  CUSTOM_NORMALIZED_DIFFERENCE,
  guessBandForRole,
  indexById,
  NORMALIZED_DIFFERENCE_INDICES,
} from "../../lib/raster-picker-mirror";
import type { ViewportStretchMethod } from "../../lib/viewport-stretch";
import { effectiveChannelRange, setChannelRange } from "../../lib/raster-histogram";
import { RasterHistogram, useRasterHistogramStats } from "./RasterHistogram";
import {
  CUSTOM_RAMP_VALUE,
  DEFAULT_CLASS_COUNT,
  DEFAULT_RAMP,
  MIN_CUSTOM_COLORS,
  opacityRangeFromBreaks,
  rangeFromBreaks,
  readBandCount,
  readBandNames,
  readRasterState,
  type RasterStateRecord,
} from "./raster-symbology/raster-state";
import {
  CustomColorsField,
  NodataControl,
  NumberField,
  RescaleControls,
} from "./raster-symbology/RasterFieldControls";
import { IndexControls, RgbControls } from "./raster-symbology/RasterBandControls";
import {
  ClassificationControls,
  ViewportStretchControls,
} from "./raster-symbology/RasterClassificationControls";

/**
 * Single-band pseudocolor (with optional discrete classification) and RGB
 * band-combination controls for a maplibre-gl-raster COG layer. Edits the
 * layer's `metadata.rasterState` (pushed to the control by the store sync) and
 * GeoLibre-owned `metadata.rasterSymbology` (consumed by the classification
 * render injection).
 *
 * @param props.layer - The selected raster store layer.
 */
export function RasterSymbologySection({
  layer,
  mapControllerRef,
}: {
  layer: GeoLibreLayer;
  mapControllerRef?: RefObject<MapEngine | null>;
}) {
  const { t } = useTranslation();
  const updateLayer = useAppStore((s) => s.updateLayer);
  const state = readRasterState(layer);
  const bandCount = readBandCount(layer);
  const bandNames = readBandNames(layer);
  const symbology = savedRasterSymbology(layer);
  const band = state.bands[0] ?? 1;

  const [stats, setStats] = useState<RasterBandStats | null>(null);
  const lastStatsRef = useRef<RasterBandStats | null>(null);

  // Status of the "Create legend from palette" action: idle, in-flight, or a
  // message key (empty palette / read error) shown beneath the button.
  const [legendStatus, setLegendStatus] = useState<"idle" | "pending" | "empty" | "error">("idle");
  // Aborts an in-flight palette read so its result can't land on a layer the
  // user has since switched away from.
  const legendAbortRef = useRef<AbortController | null>(null);

  // The embedded palette's class colors, loaded (and cached) for palette
  // rasters so the color-ramp preview shows the real colors instead of the gray
  // fallback the "palette" sentinel resolves to.
  const [paletteEntries, setPaletteEntries] = useState<PaletteLegendEntry[] | null>(null);

  // Clear the action state when the selected layer changes (like `stats`
  // above), and cancel any in-flight palette read so a late resolution never
  // attributes its outcome to the newly-selected layer.
  useEffect(() => {
    setLegendStatus("idle");
    return () => {
      legendAbortRef.current?.abort();
      legendAbortRef.current = null;
    };
  }, [layer.id]);

  // Fetch band statistics lazily once the user is classifying (equal-interval
  // and quantile both need a data range / histogram). Aborts implicitly via
  // the cache + the manager's per-layer AbortController. Stats are cleared
  // first so a band/method switch shows "Computing data range…" rather than
  // the previous band's values.
  // Locally-produced (file-backed) rasters expose only a session blob URL; pass
  // it so stats can be read directly when the control has no source URL.
  const localBytesUrl =
    typeof layer.metadata?.localBytesUrl === "string" ? layer.metadata.localBytesUrl : null;
  // Source URL used by both the palette read and the legend action: the
  // control's URL for a remote COG, or the session blob for a file-backed one.
  const rasterUrl =
    (typeof layer.source?.url === "string" ? layer.source.url : null) ?? localBytesUrl;
  // A single-band raster rendered through its embedded color table.
  const isPaletteRaster = state.mode === "single" && state.colormap === "palette";

  // Load the embedded palette colors for a palette raster (cached per layer),
  // so the ramp preview reflects the actual classes. Cleared first on a layer
  // switch so a stale preview isn't shown.
  useEffect(() => {
    setPaletteEntries(null);
    if (!isPaletteRaster || !rasterUrl) return;
    let cancelled = false;
    void getPaletteLegend(layer.id, rasterUrl)
      .then((entries) => {
        if (!cancelled) setPaletteEntries(entries);
      })
      .catch(() => {
        // A failed palette read just leaves the preview on its gray fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [layer.id, isPaletteRaster, rasterUrl]);

  useEffect(() => {
    setStats(null);
    let cancelled = false;
    if (!(symbology?.classified || symbology?.opacityClasses) || symbology.method === "manual")
      return;
    void getRasterBandStats(layer.id, band, localBytesUrl).then((result) => {
      if (!cancelled && result) setStats(result);
    });
    return () => {
      cancelled = true;
    };
  }, [
    layer.id,
    band,
    symbology?.classified,
    symbology?.opacityClasses,
    symbology?.method,
    localBytesUrl,
  ]);

  // Classification can be enabled before stats arrive (breaks fall back to the
  // [0, …, 1] default range), and switching bands while classified leaves the
  // previous band's edges in place. When fresh stats land, recompute the breaks
  // if they're the placeholder range or no longer cover the band's data, so the
  // classification follows the band without extra interaction. A range the user
  // narrowed by hand (same band, so stats is unchanged) never reaches here.
  useEffect(() => {
    if (!stats || stats === lastStatsRef.current) return;
    lastStatsRef.current = stats;
    if (!(symbology?.classified || symbology?.opacityClasses) || symbology.method === "manual")
      return;
    const isDefaultRange = symbology.breaks[0] === 0 && symbology.breaks.at(-1) === 1;
    const coversData =
      stats.min >= symbology.breaks[0] &&
      stats.max <= symbology.breaks[symbology.breaks.length - 1];
    if (isDefaultRange || !coversData) {
      // Always explicit: the breaks-derived fallback in recomputeSymbology
      // would otherwise re-use the very breaks this effect is replacing.
      recomputeSymbology({ ...symbology }, { range: [stats.min, stats.max] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stats]);

  const bandOptions = useMemo(() => {
    if (!bandCount) return [];
    return Array.from({ length: bandCount }, (_, index) => {
      const value = index + 1;
      const name = bandNames.get(value);
      return { value, label: name ? `${value}: ${name}` : `Band ${value}` };
    });
  }, [bandCount, bandNames]);

  // Colors for the ramp preview gradient. Custom ramps use their own colors;
  // built-in ramps resolve synchronously; other (sprite) colormaps are sampled
  // from the renderer's sprite asynchronously and cached. Declared here (before
  // the RGB early return) so the hook order stays stable.
  const previewRamp = symbology?.ramp ?? state.colormap ?? DEFAULT_RAMP;
  const previewCustom =
    (symbology?.customColors?.length ?? 0) >= MIN_CUSTOM_COLORS
      ? (symbology?.customColors as string[])
      : null;
  const [rampPreview, setRampPreview] = useState<readonly string[]>([]);
  const previewCustomKey = previewCustom?.join(",") ?? "";
  useEffect(() => {
    if (previewCustom) {
      setRampPreview(previewCustom);
      return;
    }
    const known = colormapColors(previewRamp);
    if (known) {
      setRampPreview(known);
      return;
    }
    let cancelled = false;
    void warmColormapColors(previewRamp).then((colors) => {
      if (!cancelled && colors) setRampPreview(colors);
    });
    return () => {
      cancelled = true;
    };
    // previewCustomKey captures the custom-colors identity for the deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewRamp, previewCustomKey]);

  // Every colormap as a swatched option, shared with the Add NetCDF dialog so
  // both pickers offer the same catalogue. Declared before the RGB early return
  // so the hook order stays stable.
  const catalogueRamps = useColormapRamps();

  // Bands whose histograms the stretch editor draws: every RGB channel, or the
  // single band of a continuous (unclassified, non-palette) pseudocolor layer.
  // Index mode is skipped -- its stretch applies to the computed index, which
  // no band histogram describes. Declared before the RGB early return so the
  // hook order stays stable.
  const rgbBands = state.bands.length >= 3 ? state.bands.slice(0, 3) : [1, 2, 3];
  const showSingleHistogram =
    state.mode === "single" &&
    !isPaletteRaster &&
    !symbology?.classified &&
    !symbology?.opacityClasses;
  const histogramBands = state.mode === "rgb" ? rgbBands : showSingleHistogram ? [band] : [];
  const histogram = useRasterHistogramStats(
    layer.id,
    histogramBands,
    localBytesUrl,
    histogramBands.length > 0,
  );

  function commit(options: {
    statePatch?: Partial<RasterStateRecord>;
    symbology?: RasterSymbology | null;
  }): void {
    const metadata: Record<string, unknown> = { ...layer.metadata };
    if (options.statePatch) {
      metadata.rasterState = { ...state, ...options.statePatch };
    }
    if (options.symbology === null) {
      delete metadata.rasterSymbology;
    } else if (options.symbology) {
      metadata.rasterSymbology = options.symbology;
    }
    updateLayer(layer.id, { metadata });
  }

  function recomputeSymbology(
    next: Pick<RasterSymbology, "ramp" | "method" | "classCount" | "customColors">,
    overrides: {
      range?: [number, number];
      manualBreaks?: number[];
      classified?: boolean;
      opacityClasses?: boolean;
    } = {},
  ): void {
    // Reusing the prior histogram here is safe: a range override only happens
    // for equal-interval (the Min/Max inputs are disabled for quantile), and
    // equal-interval breaks use only min/max — never the histogram.
    //
    // A continuous opacity ramp keeps its value domain in `breaks` alone (the
    // display stretch is edited separately and is not rewritten here), so a
    // later method / class-count edit re-derives the range from those breaks —
    // reading `state.rescale` instead would discard a Min/Max edit made through
    // the opacity controls. The gate looks at the classification state this
    // call is about to commit, not the pre-toggle one, so switching on
    // "Classify into discrete classes" still derives its classes from the full
    // data range exactly as it does from a plain continuous ramp.
    const nextClassified = overrides.classified ?? symbology?.classified ?? false;
    const range =
      overrides.range ??
      (!nextClassified && symbology?.opacityClasses && next.method === "equal-interval"
        ? (opacityRangeFromBreaks(symbology.breaks) ?? state.rescale?.[0])
        : undefined);
    const effectiveStats: RasterBandStats | null = range
      ? { min: range[0], max: range[1], histogram: stats?.histogram ?? [] }
      : stats;
    // A manual symbology whose edges already match the requested class count
    // keeps them verbatim, even past the 12-class authoring cap:
    // computeRasterBreaks clamps to that cap, which would collapse a
    // categorical table symbology (up to RASTER_MAX_STORED_CLASSES classes)
    // to an even 12-class spread on any ramp/color/method edit. A class-count
    // edit (edges no longer match) still recomputes as before.
    const manualEdges = overrides.manualBreaks ?? symbology?.breaks ?? [];
    const keepManualEdges =
      next.method === "manual" &&
      manualEdges.length === next.classCount + 1 &&
      next.classCount <= RASTER_MAX_STORED_CLASSES &&
      manualEdges.every((value) => Number.isFinite(value));
    const breaks = keepManualEdges
      ? [...manualEdges].sort((a, b) => a - b)
      : computeRasterBreaks(
          next.method,
          effectiveStats,
          next.classCount,
          overrides.manualBreaks ?? symbology?.breaks,
        );
    const custom =
      (next.customColors?.length ?? 0) >= MIN_CUSTOM_COLORS ? next.customColors : undefined;
    const classOpacities = normalizeRasterClassOpacities(
      Array.from(
        { length: breaks.length - 1 },
        (_, index) => symbology?.classOpacities?.[index] ?? 1,
      ),
      breaks.length - 1,
    );
    commit({
      // Discrete colors use the class extent as their renderer rescale. For a
      // continuous ramp, breaks describe opacity only and must not replace the
      // user's current display stretch.
      statePatch: {
        colormap: next.ramp,
        ...(nextClassified ? { rescale: rangeFromBreaks(breaks) } : {}),
      },
      symbology: {
        classified: nextClassified,
        opacityClasses: overrides.opacityClasses ?? symbology?.opacityClasses,
        ramp: next.ramp,
        method: next.method,
        // Derived from the breaks actually computed, not the requested count:
        // computeRasterBreaks clamps to the authoring cap, and a stored
        // count/breaks mismatch would make the record inconsistent (e.g. when
        // re-ramping a >12-class table symbology from the RAT panel).
        classCount: breaks.length - 1,
        breaks,
        ...(custom ? { customColors: custom } : {}),
        ...(classOpacities ? { classOpacities } : {}),
      },
    });
  }

  // Reads the raster's embedded color table and fills the layer's Legend-panel
  // entry with one item per pixel value present in the data — labelled from the
  // Raster Attribute Table when one is saved (land-cover class names like
  // NLCD), else with the bare value for the user to rename in the panel.
  // Resolves the source the same way stats do: the control's URL, or the
  // session blob for a file-backed raster.
  async function createLegendFromPalette(): Promise<void> {
    if (!rasterUrl) {
      setLegendStatus("error");
      return;
    }
    // Supersede any prior read. The layer-switch guard is the abort itself: the
    // [layer.id] effect's cleanup aborts this controller, so a resolution after
    // a switch is skipped via signal.aborted (this closure's `layer` binding
    // can't change, so comparing ids here would be dead code).
    legendAbortRef.current?.abort();
    const controller = new AbortController();
    legendAbortRef.current = controller;
    const stale = () => controller.signal.aborted;
    setLegendStatus("pending");
    try {
      const entries = await getPaletteLegend(layer.id, rasterUrl, controller.signal);
      if (stale()) return;
      if (!entries || entries.length === 0) {
        setLegendStatus("empty");
        return;
      }
      // The awaited palette read races user edits: re-read the live layer so a
      // rename or RAT label edit made meanwhile isn't lost, and only apply RAT
      // labels when the table describes the band currently rendered.
      const currentLayer =
        useAppStore.getState().layers.find((candidate) => candidate.id === layer.id) ?? layer;
      const table = savedRasterAttributeTable(currentLayer);
      const currentBand = readRasterState(currentLayer).bands[0] ?? 1;
      const labelByValue = new Map(
        table && table.band === currentBand
          ? table.rows.map((row) => [row.value, row.label] as [number, string])
          : [],
      );
      const { legend, setLegend } = useAppStore.getState();
      setLegend({
        ...setLegendCustomEntry(legend, layer.id, {
          title: currentLayer.name,
          items: entries.map((entry) => ({
            label: labelByValue.get(entry.value) ?? String(entry.value),
            color: entry.color,
          })),
        }),
        panelVisible: true,
      });
      setLegendStatus("idle");
    } catch {
      if (stale()) return;
      setLegendStatus("error");
    }
  }

  // The image palette only feeds a legend in single-band palette mode; other
  // colormaps are continuous and have no per-value classes to enumerate.
  const canCreateLegend = isPaletteRaster;

  const paletteLegendControl = canCreateLegend ? (
    <div className="space-y-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-full"
        disabled={legendStatus === "pending"}
        onClick={() => void createLegendFromPalette()}
      >
        {legendStatus === "pending"
          ? t("rasterSymbology.createLegendPending")
          : t("rasterSymbology.createLegend")}
      </Button>
      {legendStatus === "empty" && (
        <p className="text-[10px] text-muted-foreground">
          {t("rasterSymbology.createLegendEmpty")}
        </p>
      )}
      {legendStatus === "error" && (
        <p className="text-[10px] text-destructive">{t("rasterSymbology.createLegendError")}</p>
      )}
      {legendStatus !== "empty" && legendStatus !== "error" && (
        <p className="text-[10px] text-muted-foreground">{t("rasterSymbology.createLegendHint")}</p>
      )}
    </div>
  ) : null;

  // Builds the state patch for a normalized-difference index preset: assigns
  // each operand a band (guessed from band names, else 1 and 2), applies the
  // preset's default colormap, and resets rescale to the [-1, 1] auto range.
  // Mirrors the upstream control's own preset seeding so the two panels agree.
  function indexPatchFor(presetId: string): Partial<RasterStateRecord> {
    const preset = indexById(presetId) ?? NORMALIZED_DIFFERENCE_INDICES[0];
    const max = bandCount ?? Math.max(2, ...state.bands);
    const clamp = (b: number) => Math.min(Math.max(1, b), Math.max(1, max));
    const a = clamp(guessBandForRole(preset.roleA, bandNames) ?? state.bands[0] ?? 1);
    let b = clamp(guessBandForRole(preset.roleB, bandNames) ?? (a === 2 ? 1 : 2));
    // Both roles can resolve to the same band (ambiguous band names, or a
    // single-band clamp); (A - B) / (A + B) with A === B is a constant 0, so
    // nudge B to a distinct band when the image has one.
    if (b === a) b = clamp(a === 1 ? 2 : 1);
    return {
      mode: "index",
      index: preset.id,
      bands: [a, b],
      colormap: preset.colormap,
      rescale: null,
    };
  }

  // --- Mode ---
  const modeControl = (
    <div className="space-y-2">
      <Label htmlFor="rasterMode">{t("rasterSymbology.renderMode")}</Label>
      <Select
        id="rasterMode"
        value={state.mode}
        disabled={bandCount === null}
        onChange={(event) => {
          const mode = event.target.value as "single" | "rgb" | "index";
          if (mode === "rgb") {
            const bands = state.bands.length >= 3 ? state.bands.slice(0, 3) : [1, 2, 3];
            commit({ statePatch: { mode, bands }, symbology: null });
          } else if (mode === "index") {
            commit({
              statePatch: indexPatchFor(state.index ?? "ndvi"),
              symbology: null,
            });
          } else {
            commit({ statePatch: { mode } });
          }
        }}
      >
        <option value="single">{t("rasterSymbology.modeSingle")}</option>
        {(bandCount === null || bandCount >= 2) && (
          <option value="index">{t("rasterSymbology.modeIndex")}</option>
        )}
        {(bandCount === null || bandCount >= 3) && (
          <option value="rgb">{t("rasterSymbology.modeRgb")}</option>
        )}
      </Select>
      {bandCount === null && <p className="text-[10px] text-muted-foreground">Loading bands…</p>}
    </div>
  );

  const resamplingControl = layer.metadata.rasterRenderEngine === "cog-tiler-wasm" && (
    <div className="space-y-2">
      <Label htmlFor="cogResampling">{t("rasterSymbology.resampling")}</Label>
      <Select
        id="cogResampling"
        value={state.resampling ?? "nearest"}
        onChange={(event) =>
          commit({
            statePatch: { resampling: event.target.value === "nearest" ? "nearest" : "linear" },
          })
        }
      >
        <option value="nearest">{t("rasterSymbology.resamplingNearest")}</option>
        <option value="linear">{t("rasterSymbology.resamplingBilinear")}</option>
      </Select>
    </div>
  );

  if (state.mode === "rgb") {
    return (
      <div className="space-y-3">
        <Separator />
        <p className="text-xs font-semibold">{t("rasterSymbology.heading")}</p>
        {modeControl}
        {resamplingControl}
        <RgbControls
          state={state}
          bandOptions={bandOptions}
          histogramStats={histogram.stats}
          histogramLoading={histogram.loading}
          onChange={(patch) => commit({ statePatch: patch })}
        />
        <NodataControl state={state} onChange={(nodata) => commit({ statePatch: { nodata } })} />
      </div>
    );
  }

  const ramp = symbology?.ramp ?? state.colormap ?? DEFAULT_RAMP;
  const classified = symbology?.classified ?? false;
  const classCount = symbology?.classCount ?? DEFAULT_CLASS_COUNT;
  const method = symbology?.method ?? "equal-interval";
  // Reverse lives on rasterState: the control renders it for built-in
  // colormaps, and the injected texture bakes it for classified / custom.
  const reversed = state.reversed;
  const customColors = symbology?.customColors;
  const isCustom = (customColors?.length ?? 0) >= MIN_CUSTOM_COLORS;
  const rampSelectValue = isCustom ? CUSTOM_RAMP_VALUE : ramp;

  // Preserve opacity ranges when changing ramps or disabling discrete colors.
  function continuousSymbology(opts: {
    ramp: string;
    customColors?: string[];
  }): RasterSymbology | null {
    const custom =
      (opts.customColors?.length ?? 0) >= MIN_CUSTOM_COLORS ? opts.customColors : undefined;
    if (!custom && !symbology?.opacityClasses && !symbology?.classOpacities) return null;
    const breaks = symbology?.breaks ?? computeRasterBreaks(method, stats, classCount);
    return {
      classified: false,
      opacityClasses: symbology?.opacityClasses || !!symbology?.classOpacities,
      classOpacities: symbology?.classOpacities,
      ramp: opts.ramp,
      method,
      // Derived from the computed breaks (which clamp to the authoring cap)
      // so the stored record stays self-consistent.
      classCount: breaks.length - 1,
      breaks,
      customColors: custom,
    };
  }

  // Reverse is a single rasterState flag for every mode: the control reverses
  // built-in colormaps natively, and the injected texture reads it to bake the
  // flip for classified / custom ramps.
  function setReversed(next: boolean): void {
    commit({ statePatch: { reversed: next } });
  }

  /** Updates one opacity range without disturbing the other ranges. */
  function setClassOpacity(index: number, opacity: number): void {
    if (!symbology) return;
    const values = Array.from(
      { length: symbology.classCount },
      (_, classIndex) => symbology.classOpacities?.[classIndex] ?? 1,
    );
    values[index] = opacity;
    const classOpacities = normalizeRasterClassOpacities(values, symbology.classCount);
    const next = { ...symbology, classOpacities };
    if (!classOpacities) delete next.classOpacities;
    commit({ symbology: next });
  }

  /** Edits a ramp anchor while preserving continuous/discrete mode and opacity. */
  function setClassColor(index: number, color: string): void {
    if (!symbology) return;
    commit({
      symbology: {
        ...symbology,
        customColors: customColorsForRasterClassEdit(classColors, index, color, reversed),
      },
    });
  }

  // Switch to / edit / clear a user-defined ramp. `next` is the parsed color
  // list (>= 2 colors) or undefined to drop back to the named ramp.
  function setCustomColors(next: string[] | undefined): void {
    if (classified && symbology) {
      recomputeSymbology({ ramp, method, classCount, customColors: next });
    } else {
      commit({ symbology: continuousSymbology({ ramp, customColors: next }) });
    }
  }

  // Select a built-in named ramp (clears any custom colors). Classified
  // recomputes through the named ramp; continuous pushes the colormap to the
  // control (which renders it, reversal included) and drops any custom record.
  function selectNamedRamp(value: string): void {
    if (classified && symbology) {
      recomputeSymbology({
        ramp: value,
        method,
        classCount,
        customColors: undefined,
      });
    } else {
      commit({
        statePatch: { colormap: value },
        symbology: continuousSymbology({
          ramp: value,
          customColors: undefined,
        }),
      });
    }
  }

  // The picker's options, each carrying its own colors so the dropdown shows a
  // gradient swatch beside every ramp name. Plain (not memoized) because it is
  // built after the RGB early return, where a hook would break hook order.
  const rampOptions: ColorRampOption[] = [];
  // A raster may arrive with a colormap name not in the list (e.g. the
  // control's "palette" default); surface it so the picker reflects what is
  // actually rendered instead of silently showing the first.
  if (!isCustom && !COLORMAP_OPTIONS.some((o) => o.name === ramp)) {
    // The "palette" sentinel isn't a real ramp: label it clearly and preview it
    // with the embedded palette's own class colors (once loaded) rather than the
    // misleading gray fallback the name would otherwise resolve to.
    const isImagePalette = ramp === "palette";
    const paletteColors = paletteEntries?.map((entry) => entry.color) ?? [];
    rampOptions.push({
      value: ramp,
      label: isImagePalette ? t("rasterSymbology.imagePalette") : ramp,
      // The catalogue only warms names it lists, so for an out-of-catalog ramp
      // rampPreview (seeded by the previewRamp effect above) is the real source.
      colors: isImagePalette && paletteColors.length > 0 ? paletteColors : rampPreview,
    });
  }
  rampOptions.push(...catalogueRamps);
  rampOptions.push({
    value: CUSTOM_RAMP_VALUE,
    label: t("rasterSymbology.customRamp"),
    // Preview the actual user-defined colors when a custom ramp is active.
    colors: isCustom ? (customColors as string[]) : [],
  });
  const classColors = interpolateColors(
    previewCustom ?? (rampPreview.length > 0 ? rampPreview : ["#808080"]),
    classCount,
  );
  if (reversed) classColors.reverse();

  return (
    <div className="space-y-3">
      <Separator />
      <p className="text-xs font-semibold">{t("rasterSymbology.heading")}</p>
      {modeControl}
      {resamplingControl}

      {state.mode === "index" ? (
        <IndexControls
          state={state}
          bandOptions={bandOptions}
          onPreset={(id) => commit({ statePatch: indexPatchFor(id), symbology: null })}
          onBands={(bands) => commit({ statePatch: { bands } })}
        />
      ) : (
        <div className="space-y-2">
          <Label htmlFor="rasterBand">{t("rasterSymbology.band")}</Label>
          <Select
            id="rasterBand"
            value={String(band)}
            disabled={bandOptions.length === 0}
            onChange={(event) => commit({ statePatch: { bands: [Number(event.target.value)] } })}
          >
            {bandOptions.length === 0 ? (
              <option value={String(band)}>{`Band ${band}`}</option>
            ) : (
              bandOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))
            )}
          </Select>
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="rasterRamp">{t("rasterSymbology.colorRampLabel")}</Label>
        <ColorRampSelect
          id="rasterRamp"
          aria-label={t("rasterSymbology.colorRampLabel")}
          value={rampSelectValue}
          reversed={reversed}
          ramps={rampOptions}
          onValueChange={(value) => {
            if (value === CUSTOM_RAMP_VALUE) {
              // Seed the editable list synchronously from the current ramp's
              // resolved colors (or the already-resolved preview), falling back
              // to viridis so custom mode always activates with a valid (>= 2
              // color) ramp -- no async warm, so switching away can't be
              // clobbered by a late callback.
              const seed = colormapColors(ramp) ?? rampPreview;
              const colors =
                seed.length >= MIN_CUSTOM_COLORS ? seed : (colormapColors("viridis") ?? []);
              setCustomColors([...colors]);
            } else {
              selectNamedRamp(value);
            }
          }}
        />
        {isCustom && (
          <CustomColorsField
            colors={customColors as string[]}
            onCommit={(colors) => setCustomColors(colors)}
          />
        )}
      </div>

      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={reversed}
          onChange={(event) => setReversed(event.target.checked)}
        />
        {t("rasterSymbology.reverseRamp")}
      </label>

      {paletteLegendControl}

      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={classified}
          onChange={(event) => {
            if (event.target.checked) {
              recomputeSymbology({ ramp, method, classCount, customColors }, { classified: true });
            } else {
              // Keep custom colors and opacity ranges in continuous mode.
              commit({
                symbology: continuousSymbology({ ramp, customColors }),
              });
            }
          }}
        />
        {t("rasterSymbology.classifyToggle")}
      </label>

      {!classified && state.mode === "single" && (
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={symbology?.opacityClasses ?? false}
            onChange={(event) => {
              if (event.target.checked) {
                recomputeSymbology(
                  { ramp, method, classCount, customColors },
                  {
                    classified: false,
                    opacityClasses: true,
                    // A histogram's bins describe the full statistics range,
                    // so only equal intervals may use the display-range
                    // override. Quantiles must retain the histogram bounds.
                    range: method === "equal-interval" ? state.rescale?.[0] : undefined,
                  },
                );
              } else if (symbology) {
                // Mirror the classify-off handler: once opacity is gone, a
                // custom ramp is the only thing the record still expresses, so
                // drop it entirely rather than saving a dead `classified:
                // false, opacityClasses: false` blob into the project.
                const custom =
                  (customColors?.length ?? 0) >= MIN_CUSTOM_COLORS ? customColors : undefined;
                commit({
                  symbology: custom
                    ? {
                        ...symbology,
                        opacityClasses: false,
                        classOpacities: undefined,
                        customColors: custom,
                      }
                    : null,
                });
              }
            }}
          />
          {t("rasterSymbology.opacityClasses")}
        </label>
      )}

      {(classified || symbology?.opacityClasses) && symbology && (
        <ClassificationControls
          symbology={symbology}
          stats={stats}
          onMethod={(nextMethod) => recomputeSymbology({ ...symbology, method: nextMethod })}
          onClassCount={(count) => recomputeSymbology({ ...symbology, classCount: count })}
          onManualBreaks={(breaks) => {
            // Keep edges ascending: savedRasterSymbology rejects unsorted
            // breaks, which would silently collapse the classification UI.
            const sorted = [...breaks].sort((a, b) => a - b);
            commit({
              // Manual opacity breaks on a continuous ramp do not alter its
              // renderer stretch; discrete classification still uses them.
              statePatch: classified ? { rescale: rangeFromBreaks(sorted) } : undefined,
              symbology: { ...symbology, breaks: sorted },
            });
          }}
          onRange={(range) => recomputeSymbology({ ...symbology }, { range })}
          classColors={classColors}
          onClassColor={setClassColor}
          onClassOpacity={setClassOpacity}
        />
      )}

      {showSingleHistogram && (
        <div className="space-y-2">
          <Label>{t("rasterSymbology.histogram")}</Label>
          <RasterHistogram
            stats={histogram.stats.get(band) ?? null}
            range={effectiveChannelRange(state.rescale, 0, histogram.stats.get(band) ?? null)}
            isAuto={state.rescale === null}
            loading={histogram.loading}
            bandLabel={bandOptions.find((option) => option.value === band)?.label ?? `Band ${band}`}
            onCommit={(range) =>
              commit({ statePatch: { rescale: setChannelRange(state.rescale, 0, range, [range]) } })
            }
          />
        </div>
      )}

      {!classified && !symbology?.opacityClasses && (
        <RescaleControls
          rescale={state.rescale}
          onChange={(rescale) => commit({ statePatch: { rescale } })}
        />
      )}

      {!classified && (
        <ViewportStretchControls
          layerId={layer.id}
          band={band}
          mapControllerRef={mapControllerRef}
          autoUpdateInitial={state.viewportStretchAuto === true}
          onAutoUpdate={(enabled) => commit({ statePatch: { viewportStretchAuto: enabled } })}
          methodInitial={state.viewportStretchMethod ?? "minmax"}
          onMethod={(method) => commit({ statePatch: { viewportStretchMethod: method } })}
          onChange={(rescale) => commit({ statePatch: { rescale } })}
        />
      )}

      {!classified && (
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-2">
            <Label htmlFor="rasterStretch">{t("rasterSymbology.stretch")}</Label>
            <Select
              id="rasterStretch"
              value={state.stretch}
              onChange={(event) =>
                commit({
                  statePatch: {
                    stretch: event.target.value as "linear" | "log" | "sqrt",
                  },
                })
              }
            >
              <option value="linear">{t("rasterSymbology.stretchLinear")}</option>
              <option value="log">{t("rasterSymbology.stretchLog")}</option>
              <option value="sqrt">{t("rasterSymbology.stretchSqrt")}</option>
            </Select>
          </div>
          <NumberField
            label={t("rasterSymbology.gamma")}
            value={state.gamma}
            step={0.1}
            min={0.1}
            onCommit={(value) => commit({ statePatch: { gamma: value > 0 ? value : 1 } })}
          />
        </div>
      )}

      <NodataControl state={state} onChange={(nodata) => commit({ statePatch: { nodata } })} />
    </div>
  );
}
