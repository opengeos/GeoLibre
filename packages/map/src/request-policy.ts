/**
 * App-installed filter for every MapLibre resource request (tiles, sources,
 * styles, glyphs, sprites). The host decides per URL; a refused request is
 * rewritten to an empty `data:` URL so the tile errors locally without ever
 * opening a socket (strict offline mode).
 */
import type { RequestParameters, ResourceType } from "maplibre-gl";

export type MapRequestFilter = (url: string, resourceType?: ResourceType) => boolean;

let filter: MapRequestFilter | null = null;

/** A `data:` URL that answers with zero bytes: an empty vector tile, an unreadable image. */
export const BLOCKED_REQUEST_URL = "data:application/octet-stream;base64,";

export function setMapRequestFilter(next: MapRequestFilter | null): void {
  filter = next;
}

/** Whether the installed filter (if any) lets `url` through. */
export function isMapRequestAllowed(url: string, resourceType?: ResourceType): boolean {
  if (!filter) return true;
  try {
    return filter(url, resourceType);
  } catch {
    return true;
  }
}

/**
 * Compose the filter with an existing transform: a refused URL is replaced,
 * everything else is handed to `next` unchanged.
 */
export function withMapRequestFilter(
  next: (url: string, resourceType?: ResourceType) => RequestParameters | undefined,
): (url: string, resourceType?: ResourceType) => RequestParameters | undefined {
  return (url, resourceType) =>
    isMapRequestAllowed(url, resourceType) ? next(url, resourceType) : { url: BLOCKED_REQUEST_URL };
}
