/**
 * Transparent overlays in the Basemaps panel's catalog
 * (maplibre-gl-basemap-control).
 *
 * The catalog adds every raster at full opacity and has no flag for the ones
 * that only draw labels, routes, rail lines or traffic over a transparent
 * background. Code that asks whether a raster from the panel hides the style
 * beneath it has to leave these out.
 */

import type { GeoLibreLayer } from "./types";

/**
 * Catalog categories that hold only transparent overlays: labels and
 * reference layers, traffic flow, and railway infrastructure. Each is drawn
 * over a basemap rather than in place of one.
 */
const OVERLAY_CATEGORIES: ReadonlySet<string> = new Set(["Labels", "Traffic", "Transport"]);

/**
 * Providers whose rasters are transparent overlays filed under other
 * categories: the Waymarked Trails route tiles sit under Cycling and Outdoor.
 */
const OVERLAY_PROVIDERS: ReadonlySet<string> = new Set(["waymarkedtrails"]);

/**
 * Whether a layer is one of the Basemaps panel's transparent overlays.
 *
 * Their tiles are empty outside the labels, routes or traffic lines they draw,
 * so the style beneath shows through even at full opacity. The check reads the
 * catalog category and provider that `registerRasterBasemap` keeps in the
 * layer's metadata, so it works for layers restored from a saved project too.
 *
 * @param layer - A layer from the store.
 * @returns True for a Basemaps panel raster from an overlay category or provider.
 */
export function isTransparentBasemapOverlay(layer: GeoLibreLayer): boolean {
  const metadata = layer.metadata ?? {};
  if (metadata.sourceKind !== "maplibre-basemap-control") return false;
  return (
    (typeof metadata.category === "string" && OVERLAY_CATEGORIES.has(metadata.category)) ||
    (typeof metadata.basemapProvider === "string" &&
      OVERLAY_PROVIDERS.has(metadata.basemapProvider))
  );
}
