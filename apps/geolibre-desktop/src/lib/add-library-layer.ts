// Shared helper for adding a Layer Library entry to the map, used by both the
// Browser panel and the plugin API's `addLayerFromLibrary` (issue #4242).

import {
  createLayerLibraryEntryId,
  isCredentialedS3Url,
  planLayerLibraryAdd,
  unresolvedLayerLibraryJoins,
  useAppStore,
  type GeoLibreLayer,
  type LayerLibraryEntry,
} from "@geolibre/core";
import { registerZarrHeaders } from "@geolibre/map/zarr-source";
import type { GeoLibreAppAPI } from "@geolibre/plugins";
import {
  clearLayerRequestHeaders,
  registerLayerRequestHeaders,
  validateRequestHeaders,
} from "./plugin-tile-request-headers";
import { restoreLibraryLayer } from "./restore-library-layer";

export interface AddLibraryLayerOptions {
  /** Insert the new layer directly beneath the layer with this id. */
  beforeLayerId?: string;
  /** Session-only request headers (never saved with the project). */
  headers?: Record<string, string>;
  /** API method name for validation error messages. */
  method?: string;
}

export interface AddLibraryLayerResult {
  /** Final live layer id in the store (accounting for Zarr id swaps). */
  layerId: string;
  /** Join target layer ids from the entry that are absent from the project. */
  unresolvedJoins: string[];
}

function registerHeadersForLibraryLayer(
  method: string,
  layer: GeoLibreLayer,
  headers: Record<string, string> | undefined,
): () => void {
  if (!headers || Object.keys(headers).length === 0) return () => {};
  const sourceUrl = typeof layer.source.url === "string" ? layer.source.url : "";
  if (layer.type === "pmtiles" && sourceUrl && isCredentialedS3Url(sourceUrl)) {
    throw new Error(
      `${method}: options.headers is unsupported for archives signed by GeoLibre for S3.`,
    );
  }
  if (layer.type === "zarr") {
    registerZarrHeaders(layer.id, headers);
    return () => {
      registerZarrHeaders(layer.id, undefined);
    };
  }
  registerLayerRequestHeaders(method, layer, headers);
  return () => {
    clearLayerRequestHeaders(layer.id);
  };
}

/**
 * Add a non-local-file Layer Library entry to the store and run its plugin
 * restore pass when needed. Rejects when the entry requires a local file.
 */
export async function addLayerFromLibraryEntry(
  entry: LayerLibraryEntry,
  app: GeoLibreAppAPI,
  options: AddLibraryLayerOptions = {},
): Promise<AddLibraryLayerResult> {
  const method = options.method ?? "addLayerFromLibrary";
  const { beforeLayerId, headers: rawHeaders } = options;
  if (beforeLayerId !== undefined && typeof beforeLayerId !== "string") {
    throw new Error(`${method}: options.beforeLayerId must be a string.`);
  }
  const validatedHeaders =
    rawHeaders === undefined ? undefined : validateRequestHeaders(method, rawHeaders);
  const headers =
    validatedHeaders && Object.keys(validatedHeaders).length > 0 ? validatedHeaders : undefined;

  const plan = planLayerLibraryAdd(entry, { id: createLayerLibraryEntryId() });
  if (plan.kind !== "layer") {
    throw new Error(
      `${method}: entry "${entry.id}" requires a local file that cannot be read in this environment.`,
    );
  }

  const stateBefore = useAppStore.getState();
  const existingIdsBefore = new Set(stateBefore.layers.map((layer) => layer.id));
  const unresolvedJoins = unresolvedLayerLibraryJoins(entry, existingIdsBefore);
  const cleanupHeaders = registerHeadersForLibraryLayer(method, plan.layer, headers);

  try {
    stateBefore.addLayer(plan.layer, beforeLayerId ?? null);
  } catch (error) {
    cleanupHeaders();
    throw error;
  }

  await restoreLibraryLayer(plan.layer, app);

  // A Zarr restore swaps the placeholder layer id in place for the Zarr
  // control's live `zarr-layer-<n>` id. Report the live id when that happened.
  const layersAfter = useAppStore.getState().layers;
  let finalLayerId = plan.layer.id;
  if (!layersAfter.some((layer) => layer.id === plan.layer.id)) {
    const swapped = layersAfter.find(
      (layer) =>
        !existingIdsBefore.has(layer.id) &&
        layer.type === plan.layer.type &&
        layer.name === plan.layer.name,
    );
    if (swapped) {
      finalLayerId = swapped.id;
    }
  }

  return { layerId: finalLayerId, unresolvedJoins };
}
