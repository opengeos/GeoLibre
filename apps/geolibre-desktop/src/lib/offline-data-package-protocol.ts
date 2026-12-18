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
  parseOfflineDataPackageTileUrl,
  type ParsedOfflinePackageTileUrl,
} from "./offline-data-package-store";
import {
  recordOfflinePackageMissingTile,
  recordOfflinePackageTileLoaded,
  type MissingPackageTile,
} from "./offline-package-coverage";

export {
  OFFLINE_DATA_PACKAGE_PROTOCOL,
  offlineDataPackageTileUrl,
  parseOfflineDataPackageTileUrl,
  type ParsedOfflinePackageTileUrl,
};

export interface OfflinePackageProtocolDeps {
  getTile?: typeof getOfflineDataPackageTile;
  onMissingTile?: (packageId: string, tile: MissingPackageTile) => void;
  onTileLoaded?: (packageId: string, tile: MissingPackageTile) => void;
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
  const onTileLoaded = deps.onTileLoaded ?? recordOfflinePackageTileLoaded;
  const tileRef: MissingPackageTile = {
    layerId: parsed.layerId,
    z: parsed.z,
    x: parsed.x,
    y: parsed.y,
  };
  let tile: Awaited<ReturnType<typeof getTile>> = null;
  try {
    tile = await getTile(parsed.packageId, parsed.layerId, parsed.z, parsed.x, parsed.y);
  } catch {
    if (abortController?.signal.aborted) return empty;
  }
  if (abortController?.signal.aborted) return empty;
  if (!tile) {
    onMissingTile(parsed.packageId, tileRef);
    return empty;
  }
  onTileLoaded(parsed.packageId, tileRef);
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
