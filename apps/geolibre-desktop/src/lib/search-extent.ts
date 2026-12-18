/**
 * Pure helpers for the optional "Current map area" search filter.
 *
 * Kept out of the React search components so provider capability checks,
 * antimeridian handling, and notice resolution can be unit tested in isolation.
 */

import {
  type GeocodeBbox,
  type GeocoderConfig,
  geocoderSupportsBoundsFilter,
  getGeocodingProvider,
  normalizeSearchBounds,
  type SearchBoundsStatus,
} from "@geolibre/core";

/** Reason the active place search cannot be restricted to the current map area. */
export type PlaceBoundsNotice =
  | { kind: "provider-unsupported"; providerLabel: string }
  | { kind: "antimeridian" }
  | { kind: "unavailable" };

/** Resolved spatial filter inputs and UI status for one search pass. */
export interface ResolvedSearchExtent {
  /** Normalized bounds to forward to the geocoding provider, when applicable. */
  placeBounds?: GeocodeBbox;
  /** Normalized bounds to apply to local vector layer feature search, when available. */
  featureBounds?: GeocodeBbox;
  /** True when the remote place search will actually be limited to the map area. */
  placeFilterApplied: boolean;
  /** Notice explaining why place search cannot apply the map-area filter, or null. */
  notice: PlaceBoundsNotice | null;
}

/**
 * Resolve how the optional map-area filter applies to both local feature search
 * and the configured geocoding provider for `rawBounds`.
 *
 * When `limitToMapArea` is false, returns an unfiltered state with no notice.
 * When true:
 * - If the provider does not support strict spatial filtering (for example
 *   Google, Mapricot, or CartoCiudad), returns a `provider-unsupported` notice
 *   for place search while still supplying `featureBounds` for local layers.
 * - If the map extent is unavailable or invalid, returns `unavailable`.
 * - If the map extent crosses the antimeridian, supplies `featureBounds` for
 *   local layers (which handle antimeridian boxes) and returns `antimeridian`
 *   for place search so remote providers are not sent inverted coordinates.
 * - Otherwise applies `placeBounds` and `featureBounds` with no notice.
 *
 * @param limitToMapArea - Whether the user enabled the map-area filter.
 * @param rawBounds - Current map viewport `[west, south, east, north]`, if known.
 * @param config - Active resolved geocoder configuration.
 * @returns The resolved bounds and optional UI notice.
 */
export function resolveSearchExtent(
  limitToMapArea: boolean,
  rawBounds: readonly number[] | null | undefined,
  config: GeocoderConfig,
): ResolvedSearchExtent {
  if (!limitToMapArea) {
    return { placeFilterApplied: false, notice: null };
  }
  const provider = getGeocodingProvider(config.providerId);
  const status: SearchBoundsStatus = normalizeSearchBounds(rawBounds);
  const featureBounds = status.kind === "invalid" ? undefined : status.bounds;

  if (!geocoderSupportsBoundsFilter(config)) {
    return {
      featureBounds,
      placeFilterApplied: false,
      notice: { kind: "provider-unsupported", providerLabel: provider.label },
    };
  }
  if (status.kind === "invalid") {
    return {
      placeFilterApplied: false,
      notice: { kind: "unavailable" },
    };
  }
  if (status.kind === "antimeridian") {
    return {
      featureBounds,
      placeFilterApplied: false,
      notice: { kind: "antimeridian" },
    };
  }
  return {
    placeBounds: status.bounds,
    featureBounds,
    placeFilterApplied: true,
    notice: null,
  };
}

/**
 * Stable string key for a raw map viewport extent so effects only re-run when
 * the normalized area changes meaningfully (rounded to 5 decimal places, ~1 m).
 *
 * @param rawBounds - Raw `[west, south, east, north]` viewport bounds.
 * @returns A compact key representing the extent status and coordinates.
 */
export function searchExtentKey(rawBounds: readonly number[] | null | undefined): string {
  const status = normalizeSearchBounds(rawBounds);
  if (status.kind === "invalid") return "invalid";
  const rounded = status.bounds.map((value) => Number(value.toFixed(5))).join(",");
  return `${status.kind}:${rounded}`;
}
