import type { GeoLibreLayer } from "@geolibre/core";

/** Most raw GeoTIFF bytes one project file may embed. */
export const MAX_EMBEDDED_RASTER_BYTES = 64 * 1024 * 1024;
/** Layer metadata key that holds the base64 GeoTIFF. See docs/project-format.md. */
export const EMBEDDED_RASTER_KEY = "embeddedGeoTiff";

/** One layer's embedded GeoTIFF, kept apart from the project text. */
export interface ProjectRasterAttachment {
  layerId: string;
  /** The base64 GeoTIFF, as `metadata.embeddedGeoTiff` stores it. */
  data: string;
}

/** Length of the base64 text that embedding `bytes` raw bytes adds to a project file. */
export function encodedRasterLength(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** Drop a layer's embedded GeoTIFF; returns the same record when it has none. */
export function withoutEmbeddedProjectRaster(layer: GeoLibreLayer): GeoLibreLayer {
  if (!(EMBEDDED_RASTER_KEY in layer.metadata)) return layer;
  const { [EMBEDDED_RASTER_KEY]: _embedded, ...metadata } = layer.metadata;
  return { ...layer, metadata };
}

/** Raw byte size of a layer's embedded GeoTIFF, or 0 when it has no usable one. */
export function embeddedRasterSize(layer: GeoLibreLayer): number {
  const encoded = layer.metadata[EMBEDDED_RASTER_KEY];
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length % 4 !== 0) {
    return 0;
  }
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return (encoded.length / 4) * 3 - padding;
}

/** Keep attachments in layer order within the same budget the restore path uses. */
export function limitEmbeddedProjectRasters(layers: readonly GeoLibreLayer[]): GeoLibreLayer[] {
  let remainingBytes = MAX_EMBEDDED_RASTER_BYTES;
  return layers.map((layer) => {
    const bytes = embeddedRasterSize(layer);
    if (bytes === 0 || bytes > remainingBytes) return withoutEmbeddedProjectRaster(layer);
    remainingBytes -= bytes;
    return layer;
  });
}

/**
 * Split embedded GeoTIFFs from the layers that carry them, so a project can be
 * serialized without its raster bytes and stored next to them.
 *
 * @param layers - Store layers.
 * @returns The layers without raster bytes, in the same order, and the
 *   attachments that fit the per-project budget.
 */
export function detachProjectRasters(layers: readonly GeoLibreLayer[]): {
  layers: GeoLibreLayer[];
  attachments: ProjectRasterAttachment[];
} {
  return {
    layers: layers.map(withoutEmbeddedProjectRaster),
    attachments: limitEmbeddedProjectRasters(layers).flatMap((layer) => {
      const data = layer.metadata[EMBEDDED_RASTER_KEY];
      return typeof data === "string" ? [{ layerId: layer.id, data }] : [];
    }),
  };
}

/** Whether the bytes start with a classic TIFF or BigTIFF header. */
export function isTiff(header: Uint8Array): boolean {
  const [a, b, c, d] = header;
  return (
    (a === 0x49 && b === a && (c === 42 || c === 43) && d === 0) ||
    (a === 0x4d && b === a && c === 0 && (d === 42 || d === 43))
  );
}

/**
 * Encode a GeoTIFF as base64. Reads the file in slices, so a raster near the
 * limit is many short tasks rather than one long freeze and is never held in
 * memory whole next to its encoded copy.
 */
export async function encodeProjectRaster(blob: Blob): Promise<string> {
  // Align both sizes to base64's three-byte groups so only the last chunk pads.
  const chunkSize = 24 * 1024;
  const sliceSize = 64 * chunkSize;
  const chunks: string[] = [];
  for (let start = 0; start < blob.size; start += sliceSize) {
    const bytes = new Uint8Array(await blob.slice(start, start + sliceSize).arrayBuffer());
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))));
    }
  }
  return chunks.join("");
}

/** Decode base64, with the browser's native decoder where it has one. */
function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const native = (
    Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> }
  ).fromBase64;
  if (native) return native.call(Uint8Array, encoded);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Rebuild the GeoTIFF embedded in a layer, or null when it has none, exceeds
 * `remainingBytes`, or does not decode to a TIFF.
 */
export function embeddedRasterFile(layer: GeoLibreLayer, remainingBytes: number): File | null {
  const size = embeddedRasterSize(layer);
  if (size === 0 || size > remainingBytes) return null;

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = decodeBase64(String(layer.metadata[EMBEDDED_RASTER_KEY]));
  } catch {
    return null;
  }
  if (!isTiff(bytes.subarray(0, 4))) return null;
  const originalName = layer.sourcePath?.split(/[\\/]/).pop();
  const name = originalName && /\.tiff?$/i.test(originalName) ? originalName : "embedded.tif";
  return new File([bytes], name, { type: "image/tiff" });
}
