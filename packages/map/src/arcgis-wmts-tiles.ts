/**
 * ArcGIS Maps SDK `BaseTileLayer` adapter for OGC WMTS layers carrying a parsed
 * {@link WmtsLayerConfig} (issue #3980 / #3988).
 *
 * Uses the TileMatrixSet's advertised spatial reference, origin, tile size,
 * resolutions/scales, matrix dimensions, and `TileMatrixLimits` directly so
 * national projected grids such as swisstopo EPSG:2056 request exact valid
 * `(TileMatrix, TileRow, TileCol)` indices instead of Web Mercator guesses
 * that produce HTTP 400 responses.
 */

import { formatWmtsTileUrl, type WmtsLayerConfig, type WmtsTileMatrix } from "@geolibre/core";
import type { ArcgisRasterLayer, ArcgisSdk } from "./arcgis-sdk";

function epsgWkid(epsgCode: string | null): number {
  if (!epsgCode) return 3857;
  const match = /^EPSG:(\d+)$/i.exec(epsgCode.trim());
  const wkid = match ? Number.parseInt(match[1], 10) : Number.NaN;
  return Number.isFinite(wkid) ? wkid : 3857;
}

/** Check whether `(row, col)` falls within a matrix's dimensions and optional layer limits. */
export function isWmtsTileInBounds(
  config: WmtsLayerConfig,
  matrix: WmtsTileMatrix,
  row: number,
  col: number,
): boolean {
  if (row < 0 || col < 0 || row >= matrix.matrixHeight || col >= matrix.matrixWidth) {
    return false;
  }
  const limit = config.limits?.find((entry) => entry.tileMatrix === matrix.identifier);
  if (!limit) return true;
  return (
    row >= limit.minTileRow &&
    row <= limit.maxTileRow &&
    col >= limit.minTileCol &&
    col <= limit.maxTileCol
  );
}

/** Build the ArcGIS `tileInfo` descriptor from a {@link WmtsLayerConfig}. */
export function buildArcgisWmtsTileInfo(config: WmtsLayerConfig): {
  wkid: number;
  sortedMatrices: WmtsTileMatrix[];
  tileInfo: Record<string, unknown>;
} {
  const wkid = epsgWkid(config.epsgCode);
  // ArcGIS LOD level 0 is coarsest (largest resolution).
  const sortedMatrices = [...config.tileMatrices].sort((a, b) => b.resolution - a.resolution);
  const first = sortedMatrices[0];
  const spatialReference = { wkid };
  return {
    wkid,
    sortedMatrices,
    tileInfo: {
      size: [
        config.tileWidth || first?.tileWidth || 256,
        config.tileHeight || first?.tileHeight || 256,
      ],
      origin: {
        x: first?.topLeftCorner[0] ?? -20_037_508.342789244,
        y: first?.topLeftCorner[1] ?? 20_037_508.342789244,
        spatialReference,
      },
      spatialReference,
      lods: sortedMatrices.map((matrix, level) => ({
        level,
        levelValue: matrix.identifier,
        resolution: matrix.resolution,
        scale: matrix.scaleDenominator,
      })),
    },
  };
}

function emptyTileCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * Create an ArcGIS `BaseTileLayer` backed by an advertised WMTS TileMatrixSet.
 */
export function createArcgisWmtsMatrixLayer(
  sdk: ArcgisSdk,
  config: WmtsLayerConfig,
  properties: Record<string, unknown>,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (url, init) =>
    fetch(url, init),
): ArcgisRasterLayer {
  const { sortedMatrices, tileInfo } = buildArcgisWmtsTileInfo(config);
  const WmtsMatrixLayer = sdk.layers.BaseTileLayer.createSubclass({
    async fetchTile(
      this: ArcgisRasterLayer,
      level: number,
      row: number,
      col: number,
      options?: { signal?: AbortSignal },
    ) {
      const matrix = sortedMatrices[level];
      const tileW = matrix?.tileWidth ?? config.tileWidth ?? 256;
      const tileH = matrix?.tileHeight ?? config.tileHeight ?? 256;
      if (!matrix || !isWmtsTileInBounds(config, matrix, row, col)) {
        return emptyTileCanvas(tileW, tileH);
      }
      const url = formatWmtsTileUrl(config, matrix.identifier, row, col);
      const response = await fetchImpl(url, { signal: options?.signal });
      if (response.status === 204 || response.status === 404) {
        return emptyTileCanvas(tileW, tileH);
      }
      if (!response.ok) {
        throw new Error(`WMTS tile request failed with HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const bitmap = await createImageBitmap(blob);
      try {
        const canvas = emptyTileCanvas(tileW, tileH);
        const ctx = canvas.getContext("2d");
        ctx?.drawImage(bitmap, 0, 0, tileW, tileH);
        return canvas;
      } finally {
        bitmap.close();
      }
    },
  });

  return new WmtsMatrixLayer({
    ...properties,
    tileInfo,
  });
}
