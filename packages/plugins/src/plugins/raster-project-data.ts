import type { GeoLibreLayer } from "@geolibre/core";

export const MAX_EMBEDDED_RASTER_BYTES = 64 * 1024 * 1024;
export const EMBEDDED_RASTER_KEY = "embeddedGeoTiff";

export function withoutEmbeddedProjectRaster(layer: GeoLibreLayer): GeoLibreLayer {
  if (!(EMBEDDED_RASTER_KEY in layer.metadata)) return layer;
  const { [EMBEDDED_RASTER_KEY]: _embedded, ...metadata } = layer.metadata;
  return { ...layer, metadata };
}

export function embeddedRasterSize(layer: GeoLibreLayer): number {
  const encoded = layer.metadata[EMBEDDED_RASTER_KEY];
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length % 4 !== 0) {
    return 0;
  }
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return (encoded.length / 4) * 3 - padding;
}

function isTiff(header: Uint8Array): boolean {
  const [a, b, c, d] = header;
  return (
    (a === 0x49 && b === a && (c === 42 || c === 43) && d === 0) ||
    (a === 0x4d && b === a && c === 0 && (d === 42 || d === 43))
  );
}

export async function encodeProjectRaster(blob: Blob): Promise<string | null> {
  if (!isTiff(new Uint8Array(await blob.slice(0, 4).arrayBuffer()))) return null;

  const bytes = new Uint8Array(await blob.arrayBuffer());
  // Align chunks to base64's three-byte groups so only the last chunk pads.
  const chunkSize = 24 * 1024;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))));
  }
  return chunks.join("");
}

export function embeddedRasterFile(layer: GeoLibreLayer, remainingBytes: number): File | null {
  const size = embeddedRasterSize(layer);
  if (size === 0 || size > remainingBytes) return null;

  let binary: string;
  try {
    binary = atob(String(layer.metadata[EMBEDDED_RASTER_KEY]));
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (!isTiff(bytes.subarray(0, 4))) return null;
  const originalName = layer.sourcePath?.split(/[\\/]/).pop();
  const name = originalName && /\.tiff?$/i.test(originalName) ? originalName : "embedded.tif";
  return new File([bytes], name, { type: "image/tiff" });
}
