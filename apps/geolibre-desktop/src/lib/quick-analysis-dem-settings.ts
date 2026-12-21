/**
 * Lightweight settings model, validation, layer discovery, and error types for
 * the configurable Quick Analysis DEM source (issue #4166).
 *
 * Kept free of heavy runtime imports (`@geolibre/map`, `@geolibre/processing`,
 * `geotiff`) so `useDesktopSettings` and `SettingsDialog` can import it on the
 * boot path without enlarging the initial bundle.
 */

import { isWmtsLayerConfig, type GeoLibreLayer } from "@geolibre/core";
import type { ParseKeys, TFunction } from "i18next";
import { fetchableUrl } from "./url-utils";

export const QUICK_ANALYSIS_DEM_MODES = [
  "terrain3d",
  "default",
  "layer",
  "cog",
  "xyz",
  "wmts",
] as const;

export type QuickAnalysisDemMode = (typeof QUICK_ANALYSIS_DEM_MODES)[number];

export const QUICK_ANALYSIS_DEM_ENCODINGS = ["terrarium", "mapbox", "geotiff"] as const;

export type QuickAnalysisDemEncoding = (typeof QUICK_ANALYSIS_DEM_ENCODINGS)[number];

export const QUICK_ANALYSIS_VIEWSHED_OUTPUT_FORMATS = ["image", "raster"] as const;

export type QuickAnalysisViewshedOutputFormat =
  (typeof QUICK_ANALYSIS_VIEWSHED_OUTPUT_FORMATS)[number];

export type QuickAnalysisDemTileSize = 256 | 512;

export interface QuickAnalysisDemSettings {
  /** Which elevation source Quick Analysis tools sample. */
  mode: QuickAnalysisDemMode;
  /** Selected project layer id when `mode === "layer"`. */
  layerId: string;
  /** Elevation encoding when the selected project layer is WMTS or XYZ. */
  layerEncoding: QuickAnalysisDemEncoding;
  /** 1-based band number for COG/raster DEMs (`mode === "cog"` or COG layer). */
  band: number;
  /** Remote HTTP(S) COG DEM URL when `mode === "cog"`. */
  cogUrl: string;
  /** Local COG DEM filesystem path on desktop (Tauri) when `mode === "cog"`. */
  cogLocalPath: string;
  /** Display name for a local COG DEM (basename on desktop, File.name in browser). */
  cogLocalName: string;
  /** Tile URL template (`{z}`, `{x}`, `{y}`, `{-y}`) when `mode === "xyz"`. */
  xyzUrlTemplate: string;
  /** Elevation encoding for custom XYZ tiles. */
  xyzEncoding: QuickAnalysisDemEncoding;
  /** Maximum zoom level for custom XYZ tiles (0..22). */
  xyzMaxZoom: number;
  /** Tile size in pixels for custom XYZ tiles (256 or 512). */
  xyzTileSize: QuickAnalysisDemTileSize;
  /** WMTS tile URL template (`{TileMatrix}`/`{z}`, `{TileCol}`/`{x}`, `{TileRow}`/`{y}`). */
  wmtsUrlTemplate: string;
  /** Elevation encoding for custom WMTS tiles. */
  wmtsEncoding: QuickAnalysisDemEncoding;
  /** Maximum zoom level for custom WMTS tiles (0..22). */
  wmtsMaxZoom: number;
  /** Tile size in pixels for custom WMTS tiles (256 or 512). */
  wmtsTileSize: QuickAnalysisDemTileSize;
  /** Whether Quick Analysis viewshed outputs an image overlay or a georeferenced GeoTIFF raster. */
  viewshedOutputFormat: QuickAnalysisViewshedOutputFormat;
}

export const DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS: QuickAnalysisDemSettings = {
  mode: "terrain3d",
  layerId: "",
  layerEncoding: "terrarium",
  band: 1,
  cogUrl: "",
  cogLocalPath: "",
  cogLocalName: "",
  xyzUrlTemplate: "",
  xyzEncoding: "terrarium",
  xyzMaxZoom: 15,
  xyzTileSize: 256,
  wmtsUrlTemplate: "",
  wmtsEncoding: "terrarium",
  wmtsMaxZoom: 15,
  wmtsTileSize: 256,
  viewshedOutputFormat: "image",
};

const HTTP_URL_PATTERN = /^https?:\/\//i;
const MAX_BAND = 64;
const MAX_ZOOM = 22;

function isQuickAnalysisDemMode(value: unknown): value is QuickAnalysisDemMode {
  return (
    typeof value === "string" && (QUICK_ANALYSIS_DEM_MODES as readonly string[]).includes(value)
  );
}

function isQuickAnalysisDemEncoding(value: unknown): value is QuickAnalysisDemEncoding {
  return (
    typeof value === "string" && (QUICK_ANALYSIS_DEM_ENCODINGS as readonly string[]).includes(value)
  );
}

function isQuickAnalysisViewshedOutputFormat(
  value: unknown,
): value is QuickAnalysisViewshedOutputFormat {
  return (
    typeof value === "string" &&
    (QUICK_ANALYSIS_VIEWSHED_OUTPUT_FORMATS as readonly string[]).includes(value)
  );
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeHttpUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return HTTP_URL_PATTERN.test(trimmed) ? trimmed : "";
}

function normalizeTileSize(value: unknown): QuickAnalysisDemTileSize {
  return value === 512 ? 512 : 256;
}

/** Normalize persisted or untrusted Quick Analysis DEM settings. */
export function normalizeQuickAnalysisDemSettings(value: unknown): QuickAnalysisDemSettings {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS };
  }
  const candidate = value as Partial<QuickAnalysisDemSettings>;
  const cogLocalPath =
    typeof candidate.cogLocalPath === "string" ? candidate.cogLocalPath.trim() : "";
  const cogLocalName =
    typeof candidate.cogLocalName === "string" ? candidate.cogLocalName.trim() : "";
  return {
    mode: isQuickAnalysisDemMode(candidate.mode)
      ? candidate.mode
      : DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.mode,
    layerId: typeof candidate.layerId === "string" ? candidate.layerId.trim() : "",
    layerEncoding: isQuickAnalysisDemEncoding(candidate.layerEncoding)
      ? candidate.layerEncoding
      : DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.layerEncoding,
    band: clampInt(candidate.band, 1, MAX_BAND, DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.band),
    cogUrl: normalizeHttpUrl(candidate.cogUrl),
    cogLocalPath,
    cogLocalName,
    xyzUrlTemplate: normalizeHttpUrl(candidate.xyzUrlTemplate),
    xyzEncoding: isQuickAnalysisDemEncoding(candidate.xyzEncoding)
      ? candidate.xyzEncoding
      : DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.xyzEncoding,
    xyzMaxZoom: clampInt(
      candidate.xyzMaxZoom,
      0,
      MAX_ZOOM,
      DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.xyzMaxZoom,
    ),
    xyzTileSize: normalizeTileSize(candidate.xyzTileSize),
    wmtsUrlTemplate: normalizeHttpUrl(candidate.wmtsUrlTemplate),
    wmtsEncoding: isQuickAnalysisDemEncoding(candidate.wmtsEncoding)
      ? candidate.wmtsEncoding
      : DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.wmtsEncoding,
    wmtsMaxZoom: clampInt(
      candidate.wmtsMaxZoom,
      0,
      MAX_ZOOM,
      DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.wmtsMaxZoom,
    ),
    wmtsTileSize: normalizeTileSize(candidate.wmtsTileSize),
    viewshedOutputFormat: isQuickAnalysisViewshedOutputFormat(candidate.viewshedOutputFormat)
      ? candidate.viewshedOutputFormat
      : DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.viewshedOutputFormat,
  };
}

export type QuickAnalysisDemValidationError =
  | "missingLayer"
  | "missingCog"
  | "invalidCogUrl"
  | "missingXyzUrl"
  | "invalidXyzUrl"
  | "invalidXyzPlaceholders"
  | "missingWmtsUrl"
  | "invalidWmtsUrl"
  | "invalidWmtsPlaceholders";

export function hasXyzTilePlaceholders(template: string): boolean {
  return /\{z\}/i.test(template) && /\{x\}/i.test(template) && /\{-?y\}/i.test(template);
}

export function hasWmtsTilePlaceholders(template: string): boolean {
  const hasZ = /\{tilematrix\}/i.test(template) || /\{z\}/i.test(template);
  const hasX = /\{tilecol\}/i.test(template) || /\{x\}/i.test(template);
  const hasY = /\{tilerow\}/i.test(template) || /\{-?y\}/i.test(template);
  return hasZ && hasX && hasY;
}

/** Validate draft Quick Analysis DEM settings before saving in Settings. */
export function validateQuickAnalysisDemSettings(
  settings: QuickAnalysisDemSettings,
  options: { hasSessionCogFile?: boolean } = {},
): QuickAnalysisDemValidationError | null {
  switch (settings.mode) {
    case "terrain3d":
    case "default":
      return null;
    case "layer":
      return settings.layerId.trim() ? null : "missingLayer";
    case "cog": {
      const url = settings.cogUrl.trim();
      const hasLocal = Boolean(settings.cogLocalPath.trim()) || Boolean(options.hasSessionCogFile);
      if (!url && !hasLocal) return "missingCog";
      if (url && !HTTP_URL_PATTERN.test(url)) return "invalidCogUrl";
      return null;
    }
    case "xyz": {
      const url = settings.xyzUrlTemplate.trim();
      if (!url) return "missingXyzUrl";
      if (!HTTP_URL_PATTERN.test(url)) return "invalidXyzUrl";
      if (!hasXyzTilePlaceholders(url)) return "invalidXyzPlaceholders";
      return null;
    }
    case "wmts": {
      const url = settings.wmtsUrlTemplate.trim();
      if (!url) return "missingWmtsUrl";
      if (!HTTP_URL_PATTERN.test(url)) return "invalidWmtsUrl";
      if (!hasWmtsTilePlaceholders(url)) return "invalidWmtsPlaceholders";
      return null;
    }
  }
}

export type QuickAnalysisDemLayerKind = "cog" | "wmts" | "xyz";

export interface QuickAnalysisDemLayerOption {
  id: string;
  name: string;
  kind: QuickAnalysisDemLayerKind;
}

export function firstLayerTileUrl(layer: GeoLibreLayer): string | null {
  const tiles = (layer.source as { tiles?: unknown }).tiles;
  if (!Array.isArray(tiles)) return null;
  for (const entry of tiles) {
    if (typeof entry === "string" && entry.trim()) return entry.trim();
  }
  return null;
}

/**
 * Project layers that can supply numerical elevations to Quick Analysis:
 * single-file COG/raster layers, OGC WMTS layers, and tiled XYZ/raster layers.
 */
export function quickAnalysisDemLayerOptions(
  layers: readonly GeoLibreLayer[],
): QuickAnalysisDemLayerOption[] {
  const options: QuickAnalysisDemLayerOption[] = [];
  for (const layer of layers) {
    if (layer.type === "wmts") {
      if (isWmtsLayerConfig(layer.source.wmts) || firstLayerTileUrl(layer)) {
        options.push({ id: layer.id, name: layer.name, kind: "wmts" });
      }
      continue;
    }
    if (layer.type === "xyz") {
      if (firstLayerTileUrl(layer)) {
        options.push({ id: layer.id, name: layer.name, kind: "xyz" });
      }
      continue;
    }
    if (layer.type === "cog" || layer.type === "raster") {
      if (firstLayerTileUrl(layer)) {
        options.push({ id: layer.id, name: layer.name, kind: "xyz" });
        continue;
      }
      const src = layer.source as Record<string, unknown>;
      const hasFileSource =
        (fetchableUrl(layer.metadata.localBytesUrl) ?? fetchableUrl(src.url)) !== null ||
        (typeof layer.sourcePath === "string" && layer.sourcePath.trim().length > 0);
      if (hasFileSource) {
        options.push({ id: layer.id, name: layer.name, kind: "cog" });
      }
    }
  }
  return options;
}

// --- Session-scoped browser File holder -------------------------------------

let sessionDemCogFile: File | null = null;
const cacheInvalidationListeners = new Set<() => void>();

/** Current browser-picked local COG File (session-only; not persisted across reloads). */
export function getSessionDemCogFile(): File | null {
  return sessionDemCogFile;
}

/** Replace or clear the browser-picked local COG File and notify any cached reader. */
export function setSessionDemCogFile(file: File | null): void {
  sessionDemCogFile = file;
  for (const listener of cacheInvalidationListeners) {
    listener();
  }
}

/** Subscribe to session DEM file changes so the runtime reader cache can drop stale handles. */
export function onSessionDemCogFileChange(listener: () => void): () => void {
  cacheInvalidationListeners.add(listener);
  return () => {
    cacheInvalidationListeners.delete(listener);
  };
}

// --- 3D terrain change revision ---------------------------------------------

let terrainSourceRevision = 0;
const terrainRevisionListeners = new Set<() => void>();

/** Current revision bumped whenever the active 3D terrain DEM or fill-outside setting changes. */
export function getTerrainSourceRevision(): number {
  return terrainSourceRevision;
}

/** Notify listeners (such as Line of Sight and Settings) that the live 3D terrain changed. */
export function notifyTerrainSourceChanged(): void {
  terrainSourceRevision += 1;
  for (const listener of terrainRevisionListeners) {
    listener();
  }
}

/** Subscribe to 3D terrain source changes (compatible with `useSyncExternalStore`). */
export function subscribeTerrainSourceRevision(listener: () => void): () => void {
  terrainRevisionListeners.add(listener);
  return () => {
    terrainRevisionListeners.delete(listener);
  };
}

// --- Resolution errors ------------------------------------------------------

export type QuickAnalysisDemErrorCode =
  | "missing-layer"
  | "layer-not-found"
  | "layer-unsupported"
  | "missing-cog"
  | "cog-open-failed"
  | "invalid-xyz"
  | "invalid-wmts";

export class QuickAnalysisDemError extends Error {
  readonly code: QuickAnalysisDemErrorCode;
  readonly detail?: string;

  constructor(code: QuickAnalysisDemErrorCode, message: string, detail?: string) {
    super(message);
    this.name = "QuickAnalysisDemError";
    this.code = code;
    this.detail = detail;
  }
}

const DEM_ERROR_KEYS = {
  "missing-layer": "quickAnalysis.demError.missingLayer",
  "layer-not-found": "quickAnalysis.demError.layerNotFound",
  "layer-unsupported": "quickAnalysis.demError.layerUnsupported",
  "missing-cog": "quickAnalysis.demError.missingCog",
  "cog-open-failed": "quickAnalysis.demError.cogOpenFailed",
  "invalid-xyz": "quickAnalysis.demError.invalidXyz",
  "invalid-wmts": "quickAnalysis.demError.invalidWmts",
} as const satisfies Record<QuickAnalysisDemErrorCode, ParseKeys>;

interface TerrainSourceErrorLike extends Error {
  code?: unknown;
  params?: { crs?: unknown; status?: unknown };
}

/** Translate a {@link QuickAnalysisDemError} or TerrainSourceError for Quick Analysis UI. */
export function translateQuickAnalysisDemError(error: unknown, t: TFunction): string | null {
  if (error instanceof QuickAnalysisDemError) {
    if (error.code === "cog-open-failed" && error.detail) {
      return t("quickAnalysis.demError.cogOpenFailedDetail", { detail: error.detail });
    }
    return t(DEM_ERROR_KEYS[error.code]);
  }
  if (error instanceof Error && error.name === "TerrainSourceError") {
    const candidate = error as TerrainSourceErrorLike;
    const crs =
      typeof candidate.params?.crs === "string" && candidate.params.crs.trim()
        ? candidate.params.crs.trim()
        : "";
    const status =
      typeof candidate.params?.status === "number" && Number.isFinite(candidate.params.status)
        ? candidate.params.status
        : null;
    switch (candidate.code) {
      case "unsupported-wmts-crs":
        return t("quickAnalysis.demError.unsupportedWmtsCrs", { crs });
      case "wmts-crs-unresolved":
        return t("quickAnalysis.demError.wmtsCrsUnresolved", { crs });
      case "wmts-crs-transform-failed":
        return t("quickAnalysis.demError.wmtsCrsTransformFailed", { crs });
      case "tile-auth-rejected":
        return status !== null
          ? t("quickAnalysis.demError.tileAuthRejected", { status })
          : t("quickAnalysis.demError.tileAuthRejectedGeneric");
      default:
        return null;
    }
  }
  return null;
}
