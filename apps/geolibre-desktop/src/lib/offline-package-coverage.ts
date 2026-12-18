/**
 * Active offline data package coverage evaluation and view-scoped missing-tile
 * tracking (issue #4173).
 *
 * When a user opens a packaged project, `project.metadata.offlinePackage`
 * carries the package's coverage bounding box, optional tile zoom range, and
 * any truncated feature layers. This module evaluates whether the current map
 * view is inside, partially outside, or completely outside that coverage, and
 * tracks missing tiles per tile coordinate so in-bounds missing tiles stay
 * reported until they leave the viewport or become available.
 */

import { useSyncExternalStore } from "react";
import { isValidOrderedBbox } from "./offline-data-package-planner";
import type { Bbox } from "./offline-tiles";

export interface OfflinePackageTruncatedLayerInfo {
  id: string;
  name: string;
  featureCount: number;
}

export interface OfflinePackageFailedLayerInfo {
  id: string;
  name: string;
  /** Application-owned error code (never raw provider diagnostic text). */
  code: string;
}

export interface MissingTileSourceMeta {
  /** Per-layer maximum zoom level from the packaged tile source. */
  maxZoom?: number;
  /** Tile pixel size (e.g. 256 for raster tiles, 512 for vector tiles). */
  tileSize?: number;
}

export interface OfflinePackageCoverageMetadata {
  packageId: string;
  name: string;
  bbox: Bbox;
  createdAt: string;
  minZoom?: number;
  maxZoom?: number;
  layerIds: string[];
  truncatedLayers?: OfflinePackageTruncatedLayerInfo[];
  failedLayers?: OfflinePackageFailedLayerInfo[];
}

export type OfflinePackageCoverageStatus = "inside" | "partial" | "outside";

export interface MissingPackageTile {
  layerId: string;
  z: number;
  x: number;
  y: number;
}

/** Extract validated offline package coverage metadata from `project.metadata`. */
export function readOfflinePackageCoverage(
  metadata: Record<string, unknown> | undefined,
): OfflinePackageCoverageMetadata | null {
  const raw = metadata?.offlinePackage;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.packageId !== "string" || !record.packageId) return null;
  if (typeof record.name !== "string" || !record.name) return null;
  if (!isValidOrderedBbox(record.bbox)) return null;
  const layerIds = Array.isArray(record.layerIds)
    ? record.layerIds.filter((id): id is string => typeof id === "string")
    : [];
  const truncatedLayers = Array.isArray(record.truncatedLayers)
    ? record.truncatedLayers.filter(
        (item): item is OfflinePackageTruncatedLayerInfo =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).id === "string" &&
          typeof (item as Record<string, unknown>).name === "string" &&
          typeof (item as Record<string, unknown>).featureCount === "number" &&
          Number.isFinite((item as Record<string, unknown>).featureCount),
      )
    : undefined;
  const failedLayers = Array.isArray(record.failedLayers)
    ? record.failedLayers.filter(
        (item): item is OfflinePackageFailedLayerInfo =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).id === "string" &&
          typeof (item as Record<string, unknown>).name === "string" &&
          typeof (item as Record<string, unknown>).code === "string" &&
          (item as Record<string, unknown>).code !== "",
      )
    : undefined;
  return {
    packageId: record.packageId,
    name: record.name,
    bbox: [...record.bbox] as Bbox,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
    ...(typeof record.minZoom === "number" && Number.isFinite(record.minZoom)
      ? { minZoom: record.minZoom }
      : {}),
    ...(typeof record.maxZoom === "number" && Number.isFinite(record.maxZoom)
      ? { maxZoom: record.maxZoom }
      : {}),
    layerIds,
    ...(truncatedLayers && truncatedLayers.length > 0 ? { truncatedLayers } : {}),
    ...(failedLayers && failedLayers.length > 0 ? { failedLayers } : {}),
  };
}

/** Normalize a longitude into `[-180, 180]` to handle MapLibre world copies. */
function normalizeLongitude(lng: number): number {
  let wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
  if (wrapped === -180 && lng > 0) wrapped = 180;
  return wrapped;
}

/** Convert an XYZ Web Mercator tile `(z, x, y)` into its WGS84 bounding box. */
export function tileToBbox(z: number, x: number, y: number): Bbox {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const northRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  const southRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n)));
  const north = (northRad * 180) / Math.PI;
  const south = (southRad * 180) / Math.PI;
  return [west, south, east, north];
}

function bboxesIntersect(viewport: Bbox, target: Bbox): boolean {
  const [vw, vs, ve, vn] = viewport;
  const [tw, ts, te, tn] = target;
  if (vn < ts || vs > tn) return false;
  // A full-world or wider viewport intersects every longitude span.
  if (ve - vw >= 360) return true;
  if (vw <= ve) {
    // Check canonical and adjacent world-copy offsets so renderWorldCopies
    // viewports (e.g. [237.5, 37.7, 237.7, 37.9]) match [-122.5, ..., -122.3].
    const shift = Math.floor((vw + 180) / 360) * 360;
    const nw = vw - shift;
    const ne = ve - shift;
    return (
      (ne >= tw && nw <= te) ||
      (ne - 360 >= tw && nw - 360 <= te) ||
      (ne + 360 >= tw && nw + 360 <= te)
    );
  }
  return (ve >= tw && -180 <= te) || (180 >= tw && vw <= te);
}

function pointInsideBbox(lng: number, lat: number, bbox: Bbox): boolean {
  const [w, s, e, n] = bbox;
  const normLng = normalizeLongitude(lng);
  return normLng >= w && normLng <= e && lat >= s && lat <= n;
}

/**
 * Evaluate how the current map viewport relates to an active offline package's
 * stored coverage.
 */
export function evaluateOfflinePackageCoverage(params: {
  viewportBbox: Bbox | null;
  viewportCenter?: [number, number] | null;
  viewportZoom?: number | null;
  coverage: OfflinePackageCoverageMetadata;
  missingTileObserved?: boolean;
}): OfflinePackageCoverageStatus {
  const {
    viewportBbox,
    viewportCenter,
    viewportZoom,
    coverage,
    missingTileObserved = false,
  } = params;

  if (viewportBbox) {
    if (!bboxesIntersect(viewportBbox, coverage.bbox)) {
      return "outside";
    }
    const centerLng =
      viewportCenter?.[0] ??
      (viewportBbox[0] <= viewportBbox[2]
        ? (viewportBbox[0] + viewportBbox[2]) / 2
        : viewportBbox[0]);
    const centerLat = viewportCenter?.[1] ?? (viewportBbox[1] + viewportBbox[3]) / 2;
    if (!pointInsideBbox(centerLng, centerLat, coverage.bbox)) {
      return "partial";
    }
  } else if (
    viewportCenter &&
    !pointInsideBbox(viewportCenter[0], viewportCenter[1], coverage.bbox)
  ) {
    return "outside";
  }

  if (
    typeof viewportZoom === "number" &&
    Number.isFinite(viewportZoom) &&
    typeof coverage.minZoom === "number" &&
    Math.floor(viewportZoom) < coverage.minZoom
  ) {
    return "partial";
  }

  if (missingTileObserved) {
    return "partial";
  }

  return "inside";
}

// View-scoped reactive tracking for missing packaged tiles observed by the
// `geolibre-offline-pkg://` protocol handler.
export interface MissingTileSnapshot {
  readonly packageId: string | null;
  readonly count: number;
  readonly tiles: readonly MissingPackageTile[];
  readonly unscoped: boolean;
}

const listeners = new Set<() => void>();
let missingMap = new Map<string, MissingPackageTile>();
let missingSnapshot: MissingTileSnapshot = {
  packageId: null,
  count: 0,
  tiles: [],
  unscoped: false,
};

function missingTileId(tile: MissingPackageTile): string {
  return `${tile.layerId}/${tile.z}/${tile.x}/${tile.y}`;
}

function emitMissingSnapshot(next: MissingTileSnapshot): void {
  missingSnapshot = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

/**
 * Record that a tile request for `packageId` was absent from local storage.
 * When `tile` coordinates are supplied, the indicator stays active while that
 * tile intersects the viewport and clears once it leaves view or loads.
 */
export function recordOfflinePackageMissingTile(
  packageId: string,
  tile?: MissingPackageTile,
): void {
  if (!packageId) return;
  if (missingSnapshot.packageId !== packageId) {
    missingMap = new Map();
  }
  if (tile) {
    const key = missingTileId(tile);
    if (missingSnapshot.packageId === packageId && missingMap.has(key)) return;
    missingMap.set(key, tile);
    if (missingMap.size > MAX_TRACKED_MISSING_TILES) {
      const oldest = missingMap.keys().next().value;
      if (oldest !== undefined) missingMap.delete(oldest);
    }
    const tiles = [...missingMap.values()];
    emitMissingSnapshot({
      packageId,
      count:
        tiles.length +
        (missingSnapshot.packageId === packageId && missingSnapshot.unscoped ? 1 : 0),
      tiles,
      unscoped: missingSnapshot.packageId === packageId ? missingSnapshot.unscoped : false,
    });
    return;
  }
  if (missingSnapshot.packageId === packageId && missingSnapshot.unscoped) return;
  const tiles = [...missingMap.values()];
  emitMissingSnapshot({
    packageId,
    count: tiles.length + 1,
    tiles,
    unscoped: true,
  });
}

/** Remove a tile from the missing set when it successfully loads from local storage. */
export function recordOfflinePackageTileLoaded(packageId: string, tile: MissingPackageTile): void {
  if (missingSnapshot.packageId !== packageId) return;
  const key = missingTileId(tile);
  if (!missingMap.delete(key)) return;
  const tiles = [...missingMap.values()];
  const count = tiles.length + (missingSnapshot.unscoped ? 1 : 0);
  emitMissingSnapshot({
    packageId: count > 0 ? packageId : null,
    count,
    tiles,
    unscoped: count > 0 ? missingSnapshot.unscoped : false,
  });
}

const MAX_TRACKED_MISSING_TILES = 512;

function isTileRelevantToView(
  tile: MissingPackageTile,
  viewportBbox: Bbox,
  viewportZoom?: number | null,
  fallbackMaxZoom?: number,
  sourceMetaByLayerId?: ReadonlyMap<string, MissingTileSourceMeta>,
): boolean {
  if (!bboxesIntersect(viewportBbox, tileToBbox(tile.z, tile.x, tile.y))) {
    return false;
  }
  if (typeof viewportZoom === "number" && Number.isFinite(viewportZoom)) {
    const sourceMeta = sourceMetaByLayerId?.get(tile.layerId);
    const layerMaxZoom = sourceMeta?.maxZoom ?? fallbackMaxZoom;
    const tileSize = sourceMeta?.tileSize;
    // MapLibre computes covering tile zoom with a +log2(512 / tileSize) offset:
    // 256px raster tiles request cameraZoom + 1, while 512px tiles use +0.
    const zoomOffset =
      typeof tileSize === "number" && Number.isFinite(tileSize) && tileSize > 0
        ? Math.log2(512 / tileSize)
        : 0;
    const effectiveZoom = viewportZoom + zoomOffset;
    const rawMinZ = Math.floor(effectiveZoom);
    const rawMaxZ = Math.ceil(effectiveZoom);
    const relevantMinZ =
      typeof layerMaxZoom === "number" && Number.isFinite(layerMaxZoom)
        ? Math.min(rawMinZ, layerMaxZoom)
        : rawMinZ;
    const relevantMaxZ =
      typeof layerMaxZoom === "number" && Number.isFinite(layerMaxZoom)
        ? Math.min(rawMaxZ, layerMaxZoom)
        : rawMaxZ;
    if (tile.z < relevantMinZ || tile.z > relevantMaxZ) {
      return false;
    }
  }
  return true;
}

/**
 * Remove tracked missing tiles that no longer contribute to the current view
 * (either outside `viewportBbox` or outside the layer's active covering zoom band).
 */
export function pruneMissingTilesOutsideView(
  packageId: string,
  viewportBbox: Bbox | null,
  viewportZoom?: number | null,
  maxZoom?: number,
  sourceMetaByLayerId?: ReadonlyMap<string, MissingTileSourceMeta>,
): void {
  if (missingSnapshot.packageId !== packageId || !viewportBbox) return;
  let changed = false;
  for (const [key, tile] of [...missingMap.entries()]) {
    if (!isTileRelevantToView(tile, viewportBbox, viewportZoom, maxZoom, sourceMetaByLayerId)) {
      missingMap.delete(key);
      changed = true;
    }
  }
  if (!changed) return;
  const tiles = [...missingMap.values()];
  const count = tiles.length + (missingSnapshot.unscoped ? 1 : 0);
  emitMissingSnapshot({
    packageId: count > 0 ? packageId : null,
    count,
    tiles,
    unscoped: count > 0 ? missingSnapshot.unscoped : false,
  });
}

/**
 * Whether any tracked missing tile for `packageId` currently contributes to
 * the active map view (checking geographic intersection, per-layer `maxZoom`
 * overzoom clamping, and `tileSize` covering-zoom offset).
 */
export function hasMissingTileInViewport(
  snapshot: MissingTileSnapshot,
  packageId: string,
  viewportBbox: Bbox | null,
  viewportZoom?: number | null,
  maxZoom?: number,
  sourceMetaByLayerId?: ReadonlyMap<string, MissingTileSourceMeta>,
): boolean {
  if (snapshot.packageId !== packageId || snapshot.count === 0) return false;
  if (snapshot.unscoped || !viewportBbox) return true;
  return snapshot.tiles.some((tile) =>
    isTileRelevantToView(tile, viewportBbox, viewportZoom, maxZoom, sourceMetaByLayerId),
  );
}

/** Clear missing-tile tracking (when switching packages or resetting tests). */
export function clearOfflinePackageMissingTiles(packageId?: string): void {
  if (packageId && missingSnapshot.packageId !== packageId) return;
  if (missingSnapshot.packageId === null && missingSnapshot.count === 0) return;
  missingMap = new Map();
  emitMissingSnapshot({ packageId: null, count: 0, tiles: [], unscoped: false });
}

export function getOfflinePackageMissingTileSnapshot(): MissingTileSnapshot {
  return missingSnapshot;
}

export function subscribeOfflinePackageMissingTiles(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useOfflinePackageMissingTiles(): MissingTileSnapshot {
  return useSyncExternalStore(
    subscribeOfflinePackageMissingTiles,
    getOfflinePackageMissingTileSnapshot,
    getOfflinePackageMissingTileSnapshot,
  );
}
