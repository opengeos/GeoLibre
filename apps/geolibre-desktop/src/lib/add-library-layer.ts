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
import { assertSecureRequestHeaders } from "@geolibre/map/kerchunk-reference-store";
import { registerZarrHeaders } from "@geolibre/map/zarr-source";
import type { GeoLibreAppAPI } from "@geolibre/plugins";
import {
  clearLayerRequestHeaders,
  layerTileUrlPrefixes,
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

/** Whether a request to `url` stays encrypted, or on this machine. */
function isSecureOrLoopbackUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return (
    protocol === "https:" ||
    (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))
  );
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
    // The restore pass refuses these too, but only with a console warning.
    assertSecureRequestHeaders(sourceUrl, headers);
    registerZarrHeaders(layer.id, headers);
    return () => {
      registerZarrHeaders(layer.id, undefined);
    };
  }
  // The library names the URL and the plugin the credentials, so an entry must
  // not be able to have them sent in the clear.
  if (!layerTileUrlPrefixes(layer).every(isSecureOrLoopbackUrl)) {
    throw new Error(`${method}: options.headers needs an entry with an https:// URL.`);
  }
  if (!registerLayerRequestHeaders(method, layer, headers)) {
    throw new Error(`${method}: options.headers needs an entry with a tile or archive URL.`);
  }
  return () => {
    clearLayerRequestHeaders(layer.id);
  };
}

/**
 * Run the layer's restore pass and report the id it ends up under.
 *
 * A Zarr restore swaps the record in place for one with the Zarr control's own
 * `zarr-layer-<n>` id, in a single store update. Following that update, rather
 * than looking for a similar layer afterwards, keeps two adds of the same entry
 * from being given each other's id.
 */
async function restoreAndFollowLayerId(layer: GeoLibreLayer, app: GeoLibreAppAPI): Promise<string> {
  let liveId = layer.id;
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.layers === previous.layers) return;
    if (state.projectGeneration !== previous.projectGeneration) return;
    if (state.layers.length !== previous.layers.length) return;
    const index = previous.layers.findIndex((item) => item.id === liveId);
    if (index < 0 || state.layers.some((item) => item.id === liveId)) return;
    liveId = state.layers[index].id;
  });
  try {
    await restoreLibraryLayer(layer, app);
  } finally {
    unsubscribe();
  }
  return liveId;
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
      `${method}: entry "${entry.id}" requires a local file; add it from the Browser panel of the desktop app.`,
    );
  }

  const stateBefore = useAppStore.getState();
  const unresolvedJoins = unresolvedLayerLibraryJoins(
    entry,
    stateBefore.layers.map((layer) => layer.id),
  );
  const cleanupHeaders = registerHeadersForLibraryLayer(method, plan.layer, headers);

  try {
    stateBefore.addLayer(plan.layer, beforeLayerId ?? null);
  } catch (error) {
    cleanupHeaders();
    throw error;
  }

  const layerId = await restoreAndFollowLayerId(plan.layer, app);
  // The restore registered the headers again under the live id, so drop the
  // copy held for the placeholder.
  if (layerId !== plan.layer.id) cleanupHeaders();

  return { layerId, unresolvedJoins };
}
