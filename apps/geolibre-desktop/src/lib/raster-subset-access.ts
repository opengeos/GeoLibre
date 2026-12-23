import type { GeoLibreLayer } from "@geolibre/core";
import { readableStacLayerHref, StacAssetSigningError } from "@geolibre/plugins/stac-signing";

/** HTTP statuses that mean the source declined access rather than lacking range support. */
const ACCESS_REFUSED_STATUSES = new Set([401, 403, 407, 409, 451]);

/**
 * Resolve a remote COG layer through the same fresh Planetary Computer signing
 * path used when STAC layers are rendered and restored.
 *
 * Unlike rendering, extraction cannot usefully fall back to a known-protected
 * unsigned URL: doing so makes the COG reader misreport the resulting 409 as a
 * missing HTTP range feature. A signing failure is therefore kept for the UI.
 */
export function readableCogSubsetHref(
  layer: GeoLibreLayer,
  href: string,
  signal?: AbortSignal,
): Promise<string> {
  return readableStacLayerHref(layer, href, signal, { fallbackOnSigningError: false });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Find an access-refusal status retained in a lower-level COG/fetch error. */
function accessRefusedStatus(error: unknown): number | null {
  if (error instanceof StacAssetSigningError && ACCESS_REFUSED_STATUSES.has(error.status)) {
    return error.status;
  }
  const match = errorMessage(error).match(
    /(?:http(?:\s+status)?\s*[:=]?\s*)?\b(401|403|407|409|451)\b/i,
  );
  return match ? Number(match[1]) : null;
}

/**
 * Replace a misleading range-request error when the actual response refused
 * access. Other failures retain their original detail.
 */
export function rasterSubsetCogError(error: unknown): Error {
  const status = accessRefusedStatus(error);
  if (status !== null) {
    return new Error(
      `Access to this raster was refused (HTTP ${status}). The source may require permission or a fresh signed URL.`,
      { cause: error },
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}
