import type { GeoLibreLayer } from "@geolibre/core";
import type { CogSource, RenderOptions } from "cog-tiler-wasm";
import {
  getSharedRasterShaderHost,
  type RasterShaderRenderResult,
  type RasterShaderRuntimeHost,
} from "./raster-shader-host";
import {
  parseBandMathExpression,
  spectralIndexFormula,
  type BandMathNode,
  type RasterShaderSpec,
  type SpectralIndexPreset,
} from "./raster-shader-pipeline";

/** The tiler surface this module drives; the real module, or a test fake. */
export interface CogTilerModule {
  openCog(source: string | ArrayBuffer | Uint8Array | Blob): Promise<CogSource>;
}

/**
 * Wrap a tiler so each URL is opened once and shared. Opening a COG reads and
 * parses its header over range requests; a symbology edit rebuilds the
 * imagery provider but not the source, so the sync keeps one of these for
 * the widget's lifetime and forgets a URL when its last layer goes.
 */
export function cachingCogTiler(module: CogTilerModule): CogTilerModule & {
  forget(url: string): void;
  clear(): void;
} {
  const sources = new Map<string, Promise<CogSource>>();
  return {
    openCog(source) {
      if (typeof source !== "string") return module.openCog(source);
      let pending = sources.get(source);
      if (!pending) {
        pending = module.openCog(source);
        // A failed open must not poison every later attempt at the URL.
        pending.catch(() => {
          if (sources.get(source) === pending) sources.delete(source);
        });
        sources.set(source, pending);
      }
      return pending;
    },
    forget: (url) => void sources.delete(url),
    clear: () => sources.clear(),
  };
}

/** `metadata.rasterState`, as maplibre-gl-raster persists it. */
interface PersistedRasterState {
  mode?: "rgb" | "single" | "index";
  bands?: number[];
  colormap?: string;
  reversed?: boolean;
  rescale?: [number, number][] | [number, number] | null;
  nodata?: number | "auto" | "off" | null;
  stretch?: "linear" | "sqrt" | "log";
  gamma?: number;
  resampling?: "linear" | "nearest";
  indexPreset?: SpectralIndexPreset;
  expression?: string;
}

const VALID_SPECTRAL_PRESETS = new Set<SpectralIndexPreset>([
  "ndvi",
  "ndwi",
  "nbr",
  "evi",
  "savi",
  "ndsi",
  "ndbi",
]);

function isSpectralIndexPreset(value: unknown): value is SpectralIndexPreset {
  return typeof value === "string" && VALID_SPECTRAL_PRESETS.has(value as SpectralIndexPreset);
}

function isValidBandIndex(b: unknown): b is number {
  return typeof b === "number" && Number.isInteger(b) && b >= 1 && b <= 16;
}

function isOrderedRange(lo: unknown, hi: unknown): boolean {
  return (
    typeof lo === "number" &&
    typeof hi === "number" &&
    Number.isFinite(lo) &&
    Number.isFinite(hi) &&
    lo < hi
  );
}

export function isValidPersistedShaderSpec(raw: unknown): raw is RasterShaderSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const spec = raw as Record<string, unknown>;
  switch (spec.mode) {
    case "singleband":
      return isValidBandIndex(spec.band) && isOrderedRange(spec.min, spec.max);
    case "rgb":
      return (
        Array.isArray(spec.bands) &&
        spec.bands.length === 3 &&
        spec.bands.every(isValidBandIndex) &&
        Array.isArray(spec.min) &&
        spec.min.length === 3 &&
        Array.isArray(spec.max) &&
        spec.max.length === 3 &&
        spec.min.every((lo, i) => isOrderedRange(lo, (spec.max as unknown[])[i]))
      );
    case "spectral-index":
      return (
        isSpectralIndexPreset(spec.preset) &&
        Array.isArray(spec.bands) &&
        spec.bands.length >= 2 &&
        spec.bands.every(isValidBandIndex) &&
        (spec.min === undefined || spec.max === undefined || isOrderedRange(spec.min, spec.max))
      );
    case "band-math":
      if (
        typeof spec.expression !== "string" ||
        spec.expression.trim().length === 0 ||
        !isOrderedRange(spec.min, spec.max)
      ) {
        return false;
      }
      try {
        parseBandMathExpression(spec.expression.trim());
        return true;
      } catch {
        return false;
      }
    case "hillshade":
    case "slope":
    case "aspect":
      return true;
    default:
      return false;
  }
}

/**
 * Resolve a GPU/CPU {@link RasterShaderSpec} for a COG layer when the layer
 * carries an explicit `metadata.rasterShaderSpec` or a spectral-index /
 * band-math configuration in `metadata.rasterState`.
 */
export function resolveCogShaderSpec(layer: GeoLibreLayer): RasterShaderSpec | null {
  if (layer.metadata?.rasterShaderDisabled === true) {
    return null;
  }
  const explicit = layer.metadata?.rasterShaderSpec;
  if (isValidPersistedShaderSpec(explicit)) {
    return explicit;
  }
  const state = rasterState(layer);
  if (state.mode === "index") {
    const rescale =
      Array.isArray(state.rescale) &&
      state.rescale.length === 2 &&
      typeof state.rescale[0] === "number" &&
      typeof state.rescale[1] === "number"
        ? (state.rescale as [number, number])
        : undefined;
    const nodata = typeof state.nodata === "number" ? state.nodata : undefined;
    if (typeof state.expression === "string" && state.expression.trim().length > 0) {
      try {
        parseBandMathExpression(state.expression.trim());
      } catch {
        return null;
      }
      return {
        mode: "band-math",
        expression: state.expression.trim(),
        min: rescale?.[0] ?? -1,
        max: rescale?.[1] ?? 1,
        gamma: state.gamma,
        nodata,
      };
    }
    const presetKey =
      (state as { index?: unknown; indexPreset?: unknown }).index ?? state.indexPreset;
    if (isSpectralIndexPreset(presetKey)) {
      const bands = Array.isArray(state.bands) && state.bands.length >= 2 ? state.bands : [4, 3];
      return {
        mode: "spectral-index",
        preset: presetKey,
        bands,
        min: rescale?.[0] ?? -1,
        max: rescale?.[1] ?? 1,
        gamma: state.gamma,
        nodata,
      };
    }
  }
  return null;
}

function collectAstBandIndices(node: BandMathNode, out: Set<number>): void {
  switch (node.type) {
    case "band":
      out.add(node.index);
      break;
    case "unary":
      collectAstBandIndices(node.arg, out);
      break;
    case "binary":
      collectAstBandIndices(node.left, out);
      collectAstBandIndices(node.right, out);
      break;
    case "call":
      for (const arg of node.args) collectAstBandIndices(arg, out);
      break;
    case "number":
      break;
  }
}

/** Return the sorted unique 1-based band indices required to evaluate `spec`. */
export function referencedBandsForShaderSpec(
  spec: RasterShaderSpec,
  fallbackBands?: readonly number[],
): number[] {
  switch (spec.mode) {
    case "singleband":
      return [spec.band];
    case "rgb":
      return [...new Set(spec.bands)].sort((a, b) => a - b);
    case "spectral-index": {
      const refs = new Set<number>();
      collectAstBandIndices(
        parseBandMathExpression(spectralIndexFormula(spec.preset, spec.bands)),
        refs,
      );
      if (refs.size > 0) return [...refs].sort((a, b) => a - b);
      const slots = spec.bands.slice(0, spec.preset === "evi" ? 3 : 2);
      return [...new Set(slots.length > 0 ? slots : [1, 2])].sort((a, b) => a - b);
    }
    case "band-math": {
      const refs = new Set<number>();
      collectAstBandIndices(parseBandMathExpression(spec.expression), refs);
      if (refs.size > 0) return [...refs].sort((a, b) => a - b);
      return fallbackBands && fallbackBands.length > 0 ? [...fallbackBands] : [1];
    }
    case "hillshade":
    case "slope":
    case "aspect":
      return [1];
  }
}

/**
 * Unpack an interleaved RGBA tile buffer into per-channel `Float32Array` bands
 * suitable for {@link RasterShaderRuntimeHost.renderTile}. Transparent pixels
 * (`alpha === 0`) are marked as `NaN` so shader NoData masking preserves them.
 * `valueScale` restores raw band magnitude when the tile was read with a
 * zero-anchored `[0, valueScale]` linear rescale.
 */
export function unpackRgbaTileToBands(
  rgba: Uint8Array | Uint8ClampedArray,
  pixelCount: number,
  bandSlots: readonly number[],
  valueScale = 1,
  targetBands?: Float32Array[],
): Float32Array[] {
  const maxBand = Math.max(targetBands?.length ?? 0, 3, ...bandSlots);
  const bands: Float32Array[] = targetBands ? [...targetBands] : [];
  while (bands.length < maxBand) {
    bands.push(new Float32Array(pixelCount));
  }
  const scale = Number.isFinite(valueScale) && valueScale > 0 ? valueScale : 1;
  for (let ch = 0; ch < Math.min(3, bandSlots.length); ch++) {
    const slot = Math.max(0, (bandSlots[ch] ?? ch + 1) - 1);
    const target = bands[slot];
    for (let i = 0; i < pixelCount; i++) {
      const o = i * 4;
      target[i] = rgba[o + 3] === 0 ? Number.NaN : (rgba[o + ch] / 255) * scale;
    }
  }
  return bands;
}

/**
 * Resolve a common zero-anchored `[0, max]` rescale across all shader bands so
 * ratio indices (NDVI/NDWI/NBR/NDSI/NDBI) are never distorted by a per-band
 * non-zero minimum offset, and absolute expressions receive consistent scale.
 * Returns `null` when neither band statistics nor explicit rescale bounds
 * supply a finite positive scale, avoiding silent `[0, 1]` saturation on raw
 * integer reflectance COGs.
 */
function commonZeroAnchoredScale(
  bandSlots: readonly number[],
  statistics?: Record<string, BandStats> | null,
): number | null {
  if (!statistics) return null;
  let maxVal = 0;
  for (const b of bandSlots) {
    const stat = statistics[`b${b}`];
    if (!stat) return null;
    // Signed bands with negative values would be clipped at 0 by an 8-bit
    // `[0, max]` rescale; return null so callers keep the untransformed tile.
    if (typeof stat.min === "number" && Number.isFinite(stat.min) && stat.min < 0) {
      return null;
    }
    const candidate = stat.max ?? stat.percentile_98;
    if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate <= 0) {
      return null;
    }
    if (candidate > maxVal) {
      maxVal = candidate;
    }
  }
  return maxVal > 0 ? maxVal : null;
}

function sourceBandCount(source: CogSource): number | null {
  if (typeof source.info !== "function") return null;
  try {
    const info = source.info() as {
      count?: unknown;
      band_count?: unknown;
      bandCount?: unknown;
    } | null;
    const raw = info?.count ?? info?.band_count ?? info?.bandCount;
    return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Render a COG tile through {@link RasterShaderRuntimeHost} when a custom
 * spectral-index or band-math {@link RasterShaderSpec} is active on the layer.
 * Fetches every referenced band (in 3-channel RGB batches) using a shared
 * zero-anchored linear rescale (`[0, commonMax]`), then runs the shader on
 * WebGPU / WebGL2 / CPU.
 *
 * Note: `cog-tiler-wasm`'s `renderTileRGBA` returns 8-bit quantized RGBA
 * channels (256 levels across `[0, commonMax]`), so band inputs are 8-bit
 * quantized rather than full float precision. For dark targets (e.g. water or
 * shadow at low reflectance relative to `commonMax`), quantization step error
 * can noticeably skew ratio indices like NDVI. Returns `null` when verified
 * non-negative band statistics are unavailable or any required band is absent
 * so callers fall back to the untransformed tile.
 */
export async function renderCogTileWithShader(
  source: CogSource,
  z: number,
  x: number,
  y: number,
  render: RenderOptions,
  shaderSpec: RasterShaderSpec,
  size = 256,
  host: RasterShaderRuntimeHost = getSharedRasterShaderHost(),
  statistics?: Record<string, BandStats> | null,
): Promise<RasterShaderRenderResult | null> {
  const requiredBands = referencedBandsForShaderSpec(shaderSpec, render.bidx);
  const availBands = sourceBandCount(source);
  if (availBands !== null && requiredBands.some((b) => b > availBands)) {
    return null;
  }
  const pixelCount = size * size;
  const commonScale = commonZeroAnchoredScale(requiredBands, statistics);
  if (commonScale === null) return null;
  const effectiveNodata =
    "nodata" in shaderSpec &&
    typeof shaderSpec.nodata === "number" &&
    Number.isFinite(shaderSpec.nodata)
      ? shaderSpec.nodata
      : render.nodata;
  const baseReadOpts: RenderOptions = {
    resampling: render.resampling,
    ...(effectiveNodata !== undefined ? { nodata: effectiveNodata } : {}),
    // Strip display colormap/stretch/gamma and anchor rescale at 0 across all
    // channels so relative band ratios remain aligned (within 8-bit quantization).
    stretch: "linear",
    gamma: 1,
    colormap: undefined,
  };

  let bands: Float32Array[] | undefined;
  let coverageMask: Uint8Array | null = null;
  for (let offset = 0; offset < requiredBands.length; offset += 3) {
    const chunk = requiredBands.slice(offset, offset + 3);
    // cog-tiler-wasm only enters raw RGB channel packing when `bidx` has >= 3
    // entries (1- and 2-band arrays trigger single-band colormapping). Pad short
    // chunks by repeating the last band, then unpack only `chunk.length` slots.
    const paddedBidx: [number, number, number] = [
      chunk[0],
      chunk[1] ?? chunk[0],
      chunk[2] ?? chunk[chunk.length - 1],
    ];
    const rescale: [number, number][] = [
      [0, commonScale],
      [0, commonScale],
      [0, commonScale],
    ];
    const rawRgba = await source.renderTileRGBA(z, x, y, {
      ...baseReadOpts,
      bidx: paddedBidx,
      rescale,
    });
    if (!rawRgba || rawRgba.length < pixelCount * 4) return null;
    if (!coverageMask) {
      coverageMask = new Uint8Array(pixelCount);
      for (let i = 0; i < pixelCount; i++) coverageMask[i] = rawRgba[i * 4 + 3] > 0 ? 1 : 0;
    } else {
      for (let i = 0; i < pixelCount; i++) {
        if (rawRgba[i * 4 + 3] === 0) coverageMask[i] = 0;
      }
    }
    bands = unpackRgbaTileToBands(rawRgba, pixelCount, chunk, commonScale, bands);
  }
  if (!bands || !coverageMask) return null;
  // The tiler's alpha channel already encodes true source NoData pixels (which
  // unpackRgbaTileToBands turns into NaN). Omit raw `nodata` from the shader
  // spec so 8-bit quantized valid samples that round onto the nodata value are
  // not falsely masked out.
  const runtimeSpec: RasterShaderSpec =
    "nodata" in shaderSpec && shaderSpec.nodata !== undefined
      ? ({ ...shaderSpec, nodata: undefined } as RasterShaderSpec)
      : shaderSpec;
  const rendered = await host.renderTile(bands, size, size, runtimeSpec);
  // Preserve source footprint even for constant band-math expressions (e.g. `1`)
  // that reference no bands and therefore do not trigger per-band NaN masking.
  for (let i = 0; i < pixelCount; i++) {
    if (coverageMask[i] === 0) {
      const o = i * 4;
      rendered.rgba[o] = 0;
      rendered.rgba[o + 1] = 0;
      rendered.rgba[o + 2] = 0;
      rendered.rgba[o + 3] = 0;
    }
  }
  return rendered;
}

/** Per-band statistics as `CogSource.statistics()` reports them. */
export type BandStats = {
  min?: number;
  max?: number;
  percentile_2?: number;
  percentile_98?: number;
};

export function rasterState(layer: GeoLibreLayer): PersistedRasterState {
  const raw = layer.metadata?.rasterState;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as PersistedRasterState) : {};
}

/**
 * The 1-based bands a raster state renders: one for a colormapped mode, the
 * first three for RGB. Mirrors maplibre-gl-raster's own resolution so the globe
 * composites the same channels the 2D map does.
 */
export function cogRenderBands(state: PersistedRasterState, bandCount?: number | null): number[] {
  const bands = Array.isArray(state.bands) ? state.bands : [];
  const colormapped = state.mode === "single" || state.mode === "index";
  if (colormapped) return [bands[0] || 1];
  const rgb = bands.slice(0, 3).map((b) => b || 1);
  if (rgb.length >= 3) return rgb;
  // A state with fewer than three bands (a hand-authored project, an older
  // save) composites the first three when the source has them — the control's
  // own default — and otherwise draws the one band it can.
  return typeof bandCount === "number" && bandCount >= 3 ? [1, 2, 3] : [rgb[0] ?? 1];
}

/**
 * The 2–98 percentile range of a band, falling back to its min/max — the same
 * default stretch the raster control applies when the state carries no
 * explicit rescale.
 */
export function autoRange(stats: BandStats | undefined): [number, number] | null {
  if (!stats) return null;
  const lo = stats.percentile_2 ?? stats.min;
  const hi = stats.percentile_98 ?? stats.max;
  if (typeof lo !== "number" || typeof hi !== "number") return null;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  return lo === hi ? [lo, hi + 1] : [lo, hi];
}

/**
 * Translate a persisted raster state into cog-tiler render options, resolving
 * an absent rescale from the source's statistics. Mirrors the raster control's
 * `_renderOptionsFor`, so a COG looks the same on both renderers.
 */
export function cogRenderOptions(
  layer: GeoLibreLayer,
  statistics: Record<string, BandStats> | null,
): RenderOptions {
  const state = rasterState(layer);
  const colormapped = state.mode === "single" || state.mode === "index";
  const bandCount = layer.metadata?.bandCount;
  const bidx = cogRenderBands(state, typeof bandCount === "number" ? bandCount : null);
  const options: RenderOptions = {
    bidx,
    resampling: state.resampling === "linear" ? "linear" : "nearest",
  };
  if (state.stretch) options.stretch = state.stretch;
  if (typeof state.gamma === "number" && Number.isFinite(state.gamma)) options.gamma = state.gamma;
  if (colormapped) {
    if (typeof state.reversed === "boolean") options.reversed = state.reversed;
    // "palette" means the GeoTIFF's own colour table, which the tiler applies
    // when no colormap is named.
    if (state.colormap && state.colormap !== "palette") options.colormap = state.colormap;
  }
  if (state.rescale) {
    options.rescale = state.rescale;
  } else if (statistics) {
    const ranges = bidx.map((b) => autoRange(statistics[`b${b}`]));
    if (ranges.every((r): r is [number, number] => r !== null)) options.rescale = ranges;
  }
  // The tiler resolves an omitted `nodata` to the source's own declared value
  // (`opts.nodata != null ? opts.nodata : this.nodata`), which is exactly what
  // "auto" means, so "auto" is the omitted case. "off" has to be said out loud:
  // omitting it would mask on the source's nodata, the opposite of what the
  // control shows in 2D. NaN is the tiler's own "no nodata" sentinel -- it
  // gates masking on `!Number.isNaN(nodata)`.
  if (typeof state.nodata === "number") options.nodata = state.nodata;
  else if (state.nodata === "off") options.nodata = Number.NaN;
  return options;
}

/**
 * The source the tiler should open for a COG layer: the remote URL, or the
 * blob URL the raster control keeps for a file added this session. A layer
 * restored from a project with only a desktop path has nothing the globe can
 * read (the control reads it through the host's file access), so it stays
 * "2D only" until the raster control has reopened it.
 */
export function cogSourceUrl(layer: GeoLibreLayer): string | undefined {
  const url = layer.source?.url;
  if (typeof url === "string" && url) return url;
  const local = layer.metadata?.localBytesUrl;
  return typeof local === "string" && local ? local : undefined;
}

/**
 * What `styleSignature`-style change detection compares for a COG layer.
 *
 * The resolved band list is carried alongside the raw state because it is not
 * a function of the state alone: an RGB state whose `bands` array is short (a
 * hand-authored project, an older save) composites `[1, 2, 3]` or a single
 * band depending on `metadata.bandCount`, which is null until the GeoTIFF
 * header loads and resolves in place afterwards. Without it a layer built
 * during that window would keep the single-band fallback on the globe while
 * the 2D map moved on to the composite, with nothing in the signature to say
 * so.
 */
export function cogRenderSignature(layer: GeoLibreLayer): string {
  const state = rasterState(layer);
  const bandCount = layer.metadata?.bandCount;
  return JSON.stringify([
    cogSourceUrl(layer),
    state,
    cogRenderBands(state, typeof bandCount === "number" ? bandCount : null),
    resolveCogShaderSpec(layer),
    layer.metadata?.rasterShaderDisabled === true,
  ]);
}
