/**
 * Pure state-reading and range utilities extracted from `RasterSymbologySection.tsx`.
 */

import type { GeoLibreLayer } from "@geolibre/core";
import type { MapExtent } from "@geolibre/map";
import type { RasterClassificationMethod } from "@geolibre/plugins";
import { RASTER_MIN_CUSTOM_COLORS } from "@geolibre/plugins/raster-symbology";
import { normalizeStretchMethod, type ViewportStretchMethod } from "../../../lib/viewport-stretch";

export type RasterStateRecord = {
  mode: "single" | "rgb" | "index";
  bands: number[];
  /** Normalized-difference preset id (index mode only), e.g. "ndvi". */
  index?: string;
  colormap: string;
  reversed: boolean;
  rescale: [number, number][] | null;
  nodata: number | "auto" | "off";
  stretch: "linear" | "log" | "sqrt";
  gamma: number;
  resampling?: "linear" | "nearest";
  viewportStretchAuto?: boolean;
  viewportStretchMethod?: ViewportStretchMethod;
};

export const CLASSIFICATION_METHODS: {
  value: RasterClassificationMethod;
  labelKey:
    | "rasterSymbology.methodEqualInterval"
    | "rasterSymbology.methodQuantile"
    | "rasterSymbology.methodManual";
}[] = [
  { value: "equal-interval", labelKey: "rasterSymbology.methodEqualInterval" },
  { value: "quantile", labelKey: "rasterSymbology.methodQuantile" },
  { value: "manual", labelKey: "rasterSymbology.methodManual" },
];

export const DEFAULT_RAMP = "viridis";
export const DEFAULT_CLASS_COUNT = 5;
/** Sentinel `<Select>` value that switches the ramp to a user-defined list. */
export const CUSTOM_RAMP_VALUE = "__custom__";
/** A custom ramp needs at least this many colors to interpolate. */
export const MIN_CUSTOM_COLORS = RASTER_MIN_CUSTOM_COLORS;

/** True when a pre-migration project stored `reversed` on rasterSymbology. */
export function legacyReversed(layer: GeoLibreLayer): boolean {
  const sym = layer.metadata.rasterSymbology;
  return (
    typeof sym === "object" &&
    sym !== null &&
    !Array.isArray(sym) &&
    (sym as Record<string, unknown>).reversed === true
  );
}

/** Read and normalize a raster layer's persisted `metadata.rasterState`. */
export function readRasterState(layer: GeoLibreLayer): RasterStateRecord {
  const raw =
    layer.metadata.rasterState &&
    typeof layer.metadata.rasterState === "object" &&
    !Array.isArray(layer.metadata.rasterState)
      ? (layer.metadata.rasterState as Record<string, unknown>)
      : {};
  const bands = Array.isArray(raw.bands)
    ? (raw.bands.filter((b) => typeof b === "number") as number[])
    : [1];
  const rescale =
    Array.isArray(raw.rescale) &&
    raw.rescale.every((range) => Array.isArray(range) && range.length === 2)
      ? (raw.rescale as [number, number][])
      : null;
  return {
    mode: raw.mode === "rgb" ? "rgb" : raw.mode === "index" ? "index" : "single",
    bands: bands.length > 0 ? bands : [1],
    index: typeof raw.index === "string" ? raw.index : undefined,
    colormap: typeof raw.colormap === "string" ? raw.colormap : DEFAULT_RAMP,
    // Reverse lives on rasterState now; migrate projects saved before that move
    // (the flag used to live on rasterSymbology) so they keep their reversal.
    reversed: raw.reversed === true || legacyReversed(layer),
    rescale,
    nodata:
      raw.nodata === "off" || typeof raw.nodata === "number"
        ? (raw.nodata as number | "off")
        : "auto",
    stretch: raw.stretch === "log" || raw.stretch === "sqrt" ? raw.stretch : "linear",
    gamma: typeof raw.gamma === "number" && raw.gamma > 0 ? raw.gamma : 1,
    resampling:
      raw.resampling === "linear" || raw.resampling === "nearest" ? raw.resampling : undefined,
    viewportStretchAuto: raw.viewportStretchAuto === true,
    viewportStretchMethod: normalizeStretchMethod(raw.viewportStretchMethod),
  };
}

export function readBandCount(layer: GeoLibreLayer): number | null {
  const value = layer.metadata.bandCount;
  return typeof value === "number" && value > 0 ? value : null;
}

export function readBandNames(layer: GeoLibreLayer): Map<number, string> {
  const raw = layer.metadata.bandNames;
  const map = new Map<number, string>();
  if (Array.isArray(raw)) {
    for (const pair of raw) {
      if (Array.isArray(pair) && typeof pair[0] === "number" && typeof pair[1] === "string") {
        map.set(pair[0], pair[1]);
      }
    }
  }
  return map;
}

export function rangeFromBreaks(breaks: number[]): [number, number][] {
  return [[breaks[0], breaks[breaks.length - 1]]];
}

/** The value domain a continuous opacity ramp's breaks span, if they are usable. */
export function opacityRangeFromBreaks(breaks: number[]): [number, number] | undefined {
  if (breaks.length < 2) return undefined;
  const [min, max] = rangeFromBreaks(breaks)[0];
  return Number.isFinite(min) && Number.isFinite(max) && max > min ? [min, max] : undefined;
}

/**
 * Exact equality check on camera view bounds for viewport-stretch staleness guards.
 * `getViewBounds` derives from the camera, so an unmoved map yields identical
 * numbers and an exact comparison is enough.
 */
export function sameExtent(current: MapExtent | null | undefined, started: MapExtent): boolean {
  return current != null && current.every((value, index) => value === started[index]);
}
