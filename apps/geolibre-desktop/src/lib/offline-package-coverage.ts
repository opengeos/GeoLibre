/**
 * Active offline data package coverage evaluation and missing-tile signaling
 * (issue #4173).
 *
 * When a user opens a packaged project, `project.metadata.offlinePackage`
 * carries the package's coverage bounding box and optional tile zoom range.
 * This module evaluates whether the current map view is inside, partially
 * outside, or completely outside that coverage so `OfflineMapIndicator` can
 * surface a clear, non-blocking notice without false alarms right after
 * fitting the map to the packaged area.
 */

import { useSyncExternalStore } from "react";
import type { Bbox } from "./offline-tiles";

export interface OfflinePackageCoverageMetadata {
  packageId: string;
  name: string;
  bbox: Bbox;
  createdAt: string;
  minZoom?: number;
  maxZoom?: number;
  layerIds: string[];
}

export type OfflinePackageCoverageStatus = "inside" | "partial" | "outside";

function isValidBbox(value: unknown): value is Bbox {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n)) &&
    value[0] < value[2] &&
    value[1] < value[3]
  );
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
  if (!isValidBbox(record.bbox)) return null;
  const layerIds = Array.isArray(record.layerIds)
    ? record.layerIds.filter((id): id is string => typeof id === "string")
    : [];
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
  };
}

function bboxesIntersect(a: Bbox, b: Bbox): boolean {
  const [aw, as, ae, an] = a;
  const [bw, bs, be, bn] = b;
  if (an < bs || as > bn) return false;
  if (aw <= ae) {
    return ae >= bw && aw <= be;
  }
  return (ae >= bw && -180 <= be) || (180 >= bw && aw <= be);
}

function pointInsideBbox(lng: number, lat: number, bbox: Bbox): boolean {
  const [w, s, e, n] = bbox;
  return lng >= w && lng <= e && lat >= s && lat <= n;
}

/**
 * Evaluate how the current map viewport relates to an active offline package's
 * stored coverage.
 *
 * - `"outside"`: the viewport does not intersect the packaged bounding box at all.
 * - `"partial"`: the viewport center moved outside the packaged bounding box,
 *   the zoom fell below the package's stored minimum tile zoom, or a requested
 *   tile was missing from the local package.
 * - `"inside"`: the viewport is centered within the packaged area and no
 *   missing tiles were encountered.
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

// Lightweight reactive signal for missing packaged tiles observed by the
// `geolibre-offline-pkg://` protocol handler.
interface MissingTileSnapshot {
  readonly packageId: string | null;
  readonly count: number;
}

const listeners = new Set<() => void>();
let missingSnapshot: MissingTileSnapshot = { packageId: null, count: 0 };

function emitMissingSnapshot(next: MissingTileSnapshot): void {
  if (missingSnapshot.packageId === next.packageId && missingSnapshot.count === next.count) {
    return;
  }
  missingSnapshot = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

/** Record that a tile request for `packageId` was absent from local storage. */
export function recordOfflinePackageMissingTile(packageId: string): void {
  if (!packageId) return;
  if (missingSnapshot.packageId === packageId) {
    if (missingSnapshot.count > 0) return;
  }
  emitMissingSnapshot({ packageId, count: 1 });
}

/** Clear missing-tile tracking (when returning inside coverage or switching projects). */
export function clearOfflinePackageMissingTiles(packageId?: string): void {
  if (packageId && missingSnapshot.packageId !== packageId) return;
  emitMissingSnapshot({ packageId: null, count: 0 });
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
