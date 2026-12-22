import { isCredentialedS3Url, sanitizeLayerStylePatch, useAppStore } from "@geolibre/core";
import {
  createPMTilesStoreLayer,
  pmtilesVectorLayerId,
  readRemotePMTilesInfo,
  stripPMTilesProtocol,
  withPMTilesArchiveExtent,
} from "@geolibre/map/pmtiles-layer";
import type { GeoLibrePMTilesLayerOptions } from "@geolibre/plugins";
import { createLayerId } from "../components/layout/add-data/helpers";
import { pluginLayerMetadata } from "./plugin-layer-metadata";
import {
  clearLayerRequestHeaders,
  registerLayerRequestHeaders,
  validateRequestHeaders,
} from "./plugin-tile-request-headers";
import {
  validateOpacity,
  validateSourceLayers,
  withoutRenderRouting,
} from "./plugin-vector-tile-layer";

const METHOD = "addPMTilesLayer";

/**
 * Check the archive URL: HTTP(S), with or without a `pmtiles://` prefix. A
 * relative URL is resolved against the page first.
 *
 * @param value - The plugin's URL.
 * @returns The absolute URL without the prefix, normalized as Add Data stores it.
 */
function validateUrl(value: unknown): string {
  const url = stripPMTilesProtocol(typeof value === "string" ? value.trim() : "").trim();
  let parsed: URL | undefined;
  if (url) {
    try {
      parsed = new URL(url, typeof document === "undefined" ? undefined : document.baseURI);
    } catch {
      // Not a URL; rejected below.
    }
  }
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") {
    throw new Error(`${METHOD}: url must be an HTTP(S) URL of a PMTiles archive.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${METHOD}: url must not include a username or password; use options.headers.`);
  }
  // The parser also takes `https:host/a.pmtiles` or a leading space; the raw
  // spelling would then match no header prefix, and the headers go unsent.
  return parsed.href;
}

/**
 * Add a layer drawing a remote PMTiles archive for a plugin: the store record
 * Add Data → PMTiles builds, as one layer however many source layers it draws,
 * so the layer renders, styles, and saves like one the user added.
 *
 * @param name - The layer name shown in the Layers panel.
 * @param url - The archive's HTTP(S) URL.
 * @param options - The source layers to draw and the optional visibility,
 *   opacity, style, position, provenance metadata, and request headers.
 * @returns The new layer's id.
 */
export async function addPluginPMTilesLayer(
  name: string,
  url: string,
  options?: GeoLibrePMTilesLayerOptions,
): Promise<string> {
  // Plugins can be plain JavaScript; the name is the Layers panel label and is
  // saved with the project.
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${METHOD}: name must be a non-empty string.`);
  }
  const archiveUrl = validateUrl(url);
  const {
    sourceLayers: requestedSourceLayers,
    visible,
    opacity,
    beforeLayerId,
    metadata: requestedMetadata,
    headers: requestedHeaders,
    style,
    attribution,
  } = options ?? {};
  const requested =
    requestedSourceLayers === undefined
      ? undefined
      : validateSourceLayers(METHOD, requestedSourceLayers, { preserveWhitespace: true });
  validateOpacity(METHOD, opacity);
  if (visible !== undefined && typeof visible !== "boolean") {
    throw new Error(`${METHOD}: options.visible must be a boolean.`);
  }
  if (beforeLayerId !== undefined && typeof beforeLayerId !== "string") {
    throw new Error(`${METHOD}: options.beforeLayerId must be a string.`);
  }
  if (attribution !== undefined && typeof attribution !== "string") {
    throw new Error(`${METHOD}: options.attribution must be a string.`);
  }
  if (
    style !== undefined &&
    (typeof style !== "object" || style === null || Array.isArray(style))
  ) {
    throw new Error(`${METHOD}: options.style must be an object.`);
  }
  const stylePatch = sanitizeLayerStylePatch(style);
  if (
    stylePatch.fillOpacity !== undefined &&
    (stylePatch.fillOpacity < 0 || stylePatch.fillOpacity > 1)
  ) {
    delete stylePatch.fillOpacity;
  }
  if (stylePatch.circleRadius !== undefined && stylePatch.circleRadius < 0) {
    delete stylePatch.circleRadius;
  }
  const metadata = pluginLayerMetadata(METHOD, requestedMetadata);
  const headers =
    requestedHeaders === undefined ? undefined : validateRequestHeaders(METHOD, requestedHeaders);
  const archiveHeaders = headers && Object.keys(headers).length > 0 ? headers : undefined;
  if (archiveHeaders && isCredentialedS3Url(archiveUrl)) {
    throw new Error(
      `${METHOD}: options.headers is unsupported for archives signed by GeoLibre for S3.`,
    );
  }

  const projectGeneration = useAppStore.getState().projectGeneration;
  // The layer isn't in the store yet to register headers for, so the header
  // and metadata reads take them directly. Empty headers mean none of the
  // plugin's own, so those registered for the URL still apply.
  const info = await readRemotePMTilesInfo(archiveUrl, undefined, archiveHeaders).catch(
    (error: unknown) => {
      throw new Error(
        `${METHOD}: couldn't read the archive: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    },
  );
  if (useAppStore.getState().projectGeneration !== projectGeneration) {
    throw new Error(`${METHOD}: the project changed while the layer was loading.`);
  }
  if (info.tileType === "raster" && requested) {
    throw new Error(`${METHOD}: options.sourceLayers is for a vector archive; this one is raster.`);
  }
  const sourceLayers =
    info.tileType === "raster" ? [] : (requested ?? [...new Set(info.sourceLayers)]);
  if (info.tileType !== "raster") {
    if (sourceLayers.length === 0) {
      throw new Error(
        `${METHOD}: the archive's metadata lists no source layers or couldn't be read; name them in options.sourceLayers.`,
      );
    }
    // Two names can encode to one style layer id (`a/b` and `a_2Fb`), and one
    // layer can only draw one of them; Add Data splits them apart instead.
    const ids = sourceLayers.map((sourceLayer) => pmtilesVectorLayerId("", sourceLayer, "fill"));
    const clash = ids.findIndex((id, index) => ids.indexOf(id) !== index);
    if (clash !== -1) {
      throw new Error(
        `${METHOD}: source layers "${sourceLayers[ids.indexOf(ids[clash])]}" and "${sourceLayers[clash]}" can't be drawn by one layer; name one of them in options.sourceLayers.`,
      );
    }
    // An archive without metadata can't be checked, so its names are taken as given.
    const missing =
      info.sourceLayers.length > 0
        ? requested?.find((sourceLayer) => !info.sourceLayers.includes(sourceLayer))
        : undefined;
    if (missing !== undefined) {
      throw new Error(`${METHOD}: the archive has no source layer "${missing}".`);
    }
  }

  const layer = withPMTilesArchiveExtent(
    createPMTilesStoreLayer({
      id: createLayerId(),
      name,
      url: archiveUrl,
      tileType: info.tileType,
      encoding: info.encoding,
      sourceLayers,
      visible,
      opacity,
      style: stylePatch,
      attribution,
    }),
    info,
  );
  const provenance = withoutRenderRouting(metadata);
  // The PMTiles control claims a layer carrying its archive id and removes it with the archive.
  delete provenance.controlArchiveId;
  // From here the archive's reads look its headers up by URL, so they have to
  // be in place before the layer reaches the map.
  registerLayerRequestHeaders(METHOD, layer, archiveHeaders ?? null);
  try {
    useAppStore
      .getState()
      .addLayer(
        { ...layer, metadata: { ...provenance, ...layer.metadata } },
        beforeLayerId ?? null,
      );
  } catch (error) {
    clearLayerRequestHeaders(layer.id);
    throw error;
  }
  return layer.id;
}
