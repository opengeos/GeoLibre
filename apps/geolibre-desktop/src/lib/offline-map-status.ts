import type { GeoLibreLayer } from "@geolibre/core";
import type { MapDiagnosticEvent } from "@geolibre/map";
import { useSyncExternalStore } from "react";

/**
 * Tracks whether the map has encountered unavailable remote tiles or basemap
 * assets while the browser is offline (issue #4140).
 *
 * Panning outside cached coverage while offline can fail dozens of tile
 * requests per gesture. This store:
 * - classifies offline remote-network map errors so `useMapDiagnosticEvents`
 *   records at most one coalesced warning per source per offline session
 *   instead of flooding Diagnostics and layer-failure toasts;
 * - exposes a minimal `{ offline, unavailable, dismissed }` snapshot so the
 *   map canvas can show a clear, non-blocking unavailable-area indicator that
 *   clears automatically once connectivity returns.
 */

export interface OfflineMapStatusSnapshot {
  readonly offline: boolean;
  readonly unavailable: boolean;
  readonly dismissed: boolean;
}

const BROWSER_FETCH_NETWORK_ERROR_RE =
  /^(?:(?:TypeError|Error):\s*)?(?:failed to fetch|load failed|networkerror\b|ajaxerror:|network request failed)|err_internet_disconnected/i;

/** Whether the browser/runtime currently reports being offline. */
export function isNavigatorOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Whether `url` points to a local/custom protocol or loopback host rather than
 * a remote internet endpoint. Local archives (PMTiles, MBTiles, Tauri local
 * tile protocols) should continue reporting errors normally even offline.
 */
export function isLocalOrCustomUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "[::1]" ||
      host === "::1" ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

/** Extract a remote HTTP(S) origin (excluding localhost/loopback), or null. */
export function remoteHttpOrigin(url: string | undefined): string | null {
  if (!url || !/^https?:\/\//i.test(url) || isLocalOrCustomUrl(url)) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isRemoteHttpUrl(url: string | undefined): boolean {
  return remoteHttpOrigin(url) !== null;
}

/**
 * Whether a store layer loads tiles/data from a remote HTTP(S) host (including
 * `pmtiles://https://...`) rather than a local file, custom local protocol, or
 * loopback server. Used to distinguish remote from local tile failures for
 * engines like Cesium whose tile errors omit the request URL.
 */
export function layerHasRemoteSource(layer: GeoLibreLayer): boolean {
  const source = layer.source as { url?: unknown; tiles?: unknown } | undefined;
  const candidates: string[] = [];
  if (typeof source?.url === "string") candidates.push(source.url);
  if (Array.isArray(source?.tiles)) {
    for (const tile of source.tiles) {
      if (typeof tile === "string") candidates.push(tile);
    }
  }
  if (typeof layer.sourcePath === "string") candidates.push(layer.sourcePath);
  for (const raw of candidates) {
    const unwrapped = raw.startsWith("pmtiles://") ? raw.slice("pmtiles://".length) : raw;
    if (isRemoteHttpUrl(unwrapped)) return true;
  }
  return false;
}

/**
 * Whether a map-engine error event represents an expected offline remote
 * network failure (uncached tile, sprite, glyph, or style fetch) rather than a
 * local data error, HTTP 4xx/5xx server response, or style/runtime bug.
 */
export function isOfflineNetworkMapEvent(
  event: MapDiagnosticEvent,
  offline = isNavigatorOffline(),
  layers?: readonly GeoLibreLayer[],
): boolean {
  if (!offline) return false;
  if (event.status !== undefined && event.status !== 0) return false;
  if (event.url !== undefined) {
    if (!isRemoteHttpUrl(event.url)) return false;
    return event.status === 0 || BROWSER_FETCH_NETWORK_ERROR_RE.test(event.message);
  }
  // Engines like Cesium report imagery tile failures without a request URL
  // (<img> loads) and prefix the message with the layer name. Classify those as
  // offline only when the referenced layer is backed by a remote HTTP(S) source
  // so local tile decode errors remain on the normal diagnostic path.
  if (event.tiles !== undefined && event.layerId && layers) {
    const layer = layers.find((candidate) => candidate.id === event.layerId);
    if (layer && layerHasRemoteSource(layer)) return true;
  }
  // Without a URL, only match anchored browser fetch/network rejection messages
  // so local tile or layer errors (e.g. "Layer load failed: invalid GeoJSON")
  // are never swallowed while offline.
  return BROWSER_FETCH_NETWORK_ERROR_RE.test(event.message);
}

const listeners = new Set<() => void>();
const loggedOfflineSources = new Set<string>();
let listenersInstalled = false;
let snapshot: OfflineMapStatusSnapshot = {
  offline: isNavigatorOffline(),
  unavailable: false,
  dismissed: false,
};

function emitIfChanged(next: OfflineMapStatusSnapshot): void {
  if (
    snapshot.offline === next.offline &&
    snapshot.unavailable === next.unavailable &&
    snapshot.dismissed === next.dismissed
  ) {
    return;
  }
  snapshot = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Observers must not break map error handling.
    }
  }
}

function handleOnline(): void {
  loggedOfflineSources.clear();
  emitIfChanged({ offline: false, unavailable: false, dismissed: false });
}

function handleOffline(): void {
  emitIfChanged({
    offline: true,
    unavailable: snapshot.unavailable,
    dismissed: snapshot.dismissed,
  });
}

function ensureNetworkListeners(): void {
  if (listenersInstalled || typeof window === "undefined") return;
  listenersInstalled = true;
  window.addEventListener("online", handleOnline);
  window.addEventListener("offline", handleOffline);
}

/**
 * Mark that the user has panned into or requested uncached remote map content
 * while offline. Subsequent calls while already marked are O(1) no-ops.
 */
export function markOfflineMapUnavailable(): void {
  ensureNetworkListeners();
  if (!isNavigatorOffline()) return;
  emitIfChanged({
    offline: true,
    unavailable: true,
    dismissed: snapshot.dismissed,
  });
}

/** Dismiss the offline unavailable-area banner until the next reconnect cycle. */
export function dismissOfflineMapNotice(): void {
  ensureNetworkListeners();
  emitIfChanged({
    offline: snapshot.offline,
    unavailable: snapshot.unavailable,
    dismissed: true,
  });
}

/**
 * Claim the one-per-source diagnostic warning slot for the current offline
 * period. Returns `true` on the first failure for `sourceKey`, and `false` for
 * all subsequent missing tiles until connectivity returns.
 */
export function claimOfflineSourceDiagnostic(sourceKey: string): boolean {
  ensureNetworkListeners();
  if (loggedOfflineSources.has(sourceKey)) return false;
  loggedOfflineSources.add(sourceKey);
  return true;
}

/** Subscribe to offline map status changes. */
export function subscribeOfflineMapStatus(listener: () => void): () => void {
  ensureNetworkListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Read the current offline map status snapshot (pure read for `useSyncExternalStore`). */
export function getOfflineMapStatusSnapshot(): OfflineMapStatusSnapshot {
  return snapshot;
}

/** React hook returning the current offline map availability status. */
export function useOfflineMapStatus(): OfflineMapStatusSnapshot {
  return useSyncExternalStore(
    subscribeOfflineMapStatus,
    getOfflineMapStatusSnapshot,
    getOfflineMapStatusSnapshot,
  );
}

/** Reset module state (for unit tests). */
export function resetOfflineMapStatus(): void {
  loggedOfflineSources.clear();
  if (listenersInstalled && typeof window !== "undefined") {
    window.removeEventListener("online", handleOnline);
    window.removeEventListener("offline", handleOffline);
    listenersInstalled = false;
  }
  snapshot = {
    offline: isNavigatorOffline(),
    unavailable: false,
    dismissed: false,
  };
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Ignore test observer errors.
    }
  }
}
