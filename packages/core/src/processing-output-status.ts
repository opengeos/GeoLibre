import type { GeoLibreLayer } from "./types";

/**
 * Metadata key marking a layer produced by a processing or analysis tool that
 * has not yet been persisted to a permanent file or saved project (GeoLibre#3984).
 */
export const PROCESSING_OUTPUT_METADATA_KEY = "processingOutput";

/**
 * Persistence state of a processing output layer:
 * - `"unsaved-in-memory"`: vector or data-URL image output stored in memory;
 *   saving the project embeds it, or exporting writes it to its own file.
 * - `"unsaved-not-in-project"`: in-memory raster, COG, or LiDAR output whose
 *   binary payload is NOT written into `.geolibre.json`; exporting the layer
 *   is required to keep it across sessions.
 * - `null`: not a temporary processing output, or already persisted.
 */
export type ProcessingOutputStatus = "unsaved-in-memory" | "unsaved-not-in-project" | null;

function hasPersistentLocalFilePath(layer: GeoLibreLayer): boolean {
  const localFilePath = layer.metadata?.localFilePath;
  return typeof localFilePath === "string" && localFilePath.trim().length > 0;
}

function hasPersistentRemoteUrl(layer: GeoLibreLayer): boolean {
  const url = layer.source?.url;
  return typeof url === "string" && /^https?:\/\//i.test(url.trim());
}

/** Return metadata tagged as a temporary processing output. */
export function withProcessingOutputMetadata(
  metadata: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ...metadata, [PROCESSING_OUTPUT_METADATA_KEY]: true };
}

/** Return metadata with the temporary processing-output marker removed. */
export function withoutProcessingOutputMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (!(PROCESSING_OUTPUT_METADATA_KEY in metadata)) return metadata;
  const { [PROCESSING_OUTPUT_METADATA_KEY]: _removed, ...rest } = metadata;
  return rest;
}

/**
 * Classify whether a layer should display an unsaved processing-output
 * indicator in the Layers panel and explain its storage behavior.
 */
export function processingOutputStatus(layer: GeoLibreLayer): ProcessingOutputStatus {
  if (layer.metadata?.[PROCESSING_OUTPUT_METADATA_KEY] !== true) return null;

  // A layer backed by a real local file on disk is already saved permanently.
  if (hasPersistentLocalFilePath(layer)) return null;

  const isBinaryExternalLayer =
    layer.type === "cog" || layer.type === "raster" || layer.type === "lidar";
  if (isBinaryExternalLayer) {
    const hasLocalBytes =
      typeof layer.metadata?.localBytesUrl === "string" &&
      layer.metadata.localBytesUrl.trim().length > 0;
    if (!hasLocalBytes && hasPersistentRemoteUrl(layer)) return null;
    return "unsaved-not-in-project";
  }

  return "unsaved-in-memory";
}

/**
 * Whether saving the `.geolibre` / `.geolibre.json` project durably persists
 * this temporary processing output (so its unsaved indicator should clear on
 * project save).
 */
export function layerPersistedInProjectSave(
  layer: GeoLibreLayer,
  options?: { embedData?: boolean },
): boolean {
  const status = processingOutputStatus(layer);
  if (status !== "unsaved-in-memory") return false;
  if (options?.embedData === false) return false;
  return true;
}
