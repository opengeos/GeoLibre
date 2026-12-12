/**
 * Pure constants and native offline layer construction helpers extracted from
 * `BasemapExtractPanel.tsx`.
 */

import type { NativeOfflinePackage } from "../../../lib/native-offline-packages";
import {
  nativeMbtilesTileUrl,
  registerNativeMbtilesProtocol,
} from "../../../lib/native-mbtiles-protocol";
import { createBaseLayer } from "../add-data/helpers";

/** Floating panel geometry (px); the user can drag and resize it in the map area. */
export const PANEL_LIMITS = { defaultWidth: 320, margin: 12, minWidth: 260, minHeight: 240 };

export type Phase = "idle" | "running" | "done";

/**
 * Past this longitude span the extract preview switches from the 4-corner SVG
 * polygon to the engine's native extent rectangle so pole/globe projection does
 * not degenerate into a diagonal line.
 */
export const MAX_OVERLAY_SPAN_DEG = 170;

/** Build a project-owned overlay whose source stays in managed native storage. */
export function managedMbtilesLayer(
  entry: NativeOfflinePackage,
  sourceLayers: string[],
  format: string,
) {
  registerNativeMbtilesProtocol();
  return {
    ...createBaseLayer(
      entry.name,
      "mbtiles",
      {
        type: entry.tileType,
        tiles: [nativeMbtilesTileUrl(entry.savedPath)],
        sourceLayers,
        tileSize: 256,
        bounds: entry.bbox,
        minzoom: entry.minZoom,
        maxzoom: entry.maxZoom,
      },
      {
        nativeOfflinePackageId: entry.id,
        sourceKind: "mbtiles-file",
        sourceLayers,
        tileType: entry.tileType,
        format,
        scheme: "tms",
        bounds: entry.bbox,
        minzoom: entry.minZoom,
        maxzoom: entry.maxZoom,
      },
    ),
    sourcePath: entry.savedPath,
  };
}
