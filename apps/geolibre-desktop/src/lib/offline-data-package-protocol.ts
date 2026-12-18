/**
 * Custom MapLibre protocol (`geolibre-offline-pkg://`) that serves raster and
 * vector tiles stored inside managed Offline Data Packages (IndexedDB) with
 * zero network access (issue #4173).
 */

import { addProtocol, config, type RequestParameters } from "maplibre-gl";
import {
  getOfflineDataPackageTile,
  OFFLINE_DATA_PACKAGE_PROTOCOL,
  offlineDataPackageTileUrl,
} from "./offline-data-package-store";
import { recordOfflinePackageMissingTile } from "./offline-package-coverage";

export { OFFLINE_DATA_PACKAGE_PROTOCOL, offlineDataPackageTileUrl };

export interface ParsedOfflinePackageTileUrl {
  packageId: string;
  layerId: string;
  z: number;
  x: number;
  y: number;
}

/**
 * Parse a `geolibre-offline-pkg://tile/<packageId>/<layerId>/<z>/<x>/<y>` URL.
 * Returns null for malformed URLs or non-integer coordinates.
 */
export function parseOfflineDataPackageTileUrl(url: string): ParsedOfflinePackageTileUrl | null {
  const prefix = `${OFFLINE_DATA_PACKAGE_PROTOCOL}://tile/`;
  if (!url.startsWith(prefix)) return null;
  const rest = url.slice(prefix.length).split("?", 1)[0];
  const parts = rest.split("/");
  if (parts.length !== 5) return null;
  const [rawPackageId, rawLayerId, rawZ, rawX, rawY] = parts;
  let packageId: string;
  let layerId: string;
  try {
    packageId = decodeURIComponent(rawPackageId);
    layerId = decodeURIComponent(rawLayerId);
  } catch {
    return null;
  }
  if (!packageId || !layerId) return null;
  const z = Number(rawZ);
  const x = Number(rawX);
  const y = Number(rawY);
  if (
    !Number.isInteger(z) ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    z < 0 ||
    x < 0 ||
    y < 0
  ) {
    return null;
  }
  return { packageId, layerId, z, x, y };
}

export interface OfflinePackageProtocolDeps {
  getTile?: typeof getOfflineDataPackageTile;
  onMissingTile?: (packageId: string) => void;
}

/**
 * Protocol handler for `geolibre-offline-pkg://` requests. Reads tile bytes
 * directly from local managed storage and returns an empty buffer when a tile
 * is outside the package's stored coverage.
 */
export async function offlineDataPackageProtocolHandler(
  params: RequestParameters,
  abortController?: AbortController,
  deps: OfflinePackageProtocolDeps = {},
): Promise<{ data: ArrayBuffer }> {
  const empty = { data: new ArrayBuffer(0) };
  if (abortController?.signal.aborted) return empty;
  const parsed = parseOfflineDataPackageTileUrl(params.url);
  if (!parsed) return empty;
  const getTile = deps.getTile ?? getOfflineDataPackageTile;
  const onMissingTile = deps.onMissingTile ?? recordOfflinePackageMissingTile;
  const tile = await getTile(parsed.packageId, parsed.layerId, parsed.z, parsed.x, parsed.y);
  if (abortController?.signal.aborted) return empty;
  if (!tile) {
    onMissingTile(parsed.packageId);
    return empty;
  }
  if (tile.empty || tile.data.byteLength === 0) {
    // Confirmed empty tile (e.g. HTTP 204 over ocean) within packaged coverage:
    // return an empty buffer without flagging missing coverage.
    return empty;
  }
  return { data: tile.data };
}

/** Register the `geolibre-offline-pkg://` MapLibre protocol handler once. */
export function ensureOfflineDataPackageProtocol(): void {
  const registered = (config as { REGISTERED_PROTOCOLS?: Record<string, unknown> })
    .REGISTERED_PROTOCOLS?.[OFFLINE_DATA_PACKAGE_PROTOCOL];
  if (registered) return;
  addProtocol(OFFLINE_DATA_PACKAGE_PROTOCOL, (params, abortController) =>
    offlineDataPackageProtocolHandler(params, abortController),
  );
}
