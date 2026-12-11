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
import { fetchWmtsTileBytes } from "./wmts-tile-protocol";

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

/** Build the ArcGIS `tileInfo`, `spatialReference`, and `fullExtent` from a {@link WmtsLayerConfig}. */
export function buildArcgisWmtsTileInfo(config: WmtsLayerConfig): {
  wkid: number;
  sortedMatrices: WmtsTileMatrix[];
  spatialReference: { wkid: number };
  fullExtent: {
    xmin: number;
    ymin: number;
    xmax: number;
    ymax: number;
    spatialReference: { wkid: number };
  };
  tileInfo: Record<string, unknown>;
} {
  const wkid = epsgWkid(config.epsgCode);
  // ArcGIS LOD level 0 is coarsest (largest resolution).
  const sortedMatrices = [...config.tileMatrices].sort((a, b) => b.resolution - a.resolution);
  const first = sortedMatrices[0];
  const spatialReference = { wkid };
  const originX = first?.topLeftCorner[0] ?? -20_037_508.342789244;
  const originY = first?.topLeftCorner[1] ?? 20_037_508.342789244;
  const tileW = config.tileWidth || first?.tileWidth || 256;
  const tileH = config.tileHeight || first?.tileHeight || 256;
  const extentWidth = first
    ? first.matrixWidth * first.tileWidth * first.resolution
    : 40_075_016.68557849;
  const extentHeight = first
    ? first.matrixHeight * first.tileHeight * first.resolution
    : 40_075_016.68557849;
  const fullExtent = {
    xmin: originX,
    ymin: originY - extentHeight,
    xmax: originX + extentWidth,
    ymax: originY,
    spatialReference,
  };
  return {
    wkid,
    sortedMatrices,
    spatialReference,
    fullExtent,
    tileInfo: {
      size: [tileW, tileH],
      origin: {
        x: originX,
        y: originY,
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
  fetchBytesOverride?: (url: string, signal: AbortSignal) => Promise<ArrayBuffer | null>,
): ArcgisRasterLayer {
  const { sortedMatrices, spatialReference, fullExtent, tileInfo } =
    buildArcgisWmtsTileInfo(config);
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
      const signal = options?.signal ?? new AbortController().signal;
      const bytes = await (fetchBytesOverride ?? fetchWmtsTileBytes)(url, signal);
      if (!bytes || bytes.byteLength === 0) {
        return emptyTileCanvas(tileW, tileH);
      }
      const bitmap = await createImageBitmap(new Blob([bytes]));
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
    spatialReference,
    fullExtent,
    tileInfo,
  });
}
