import { parseProject, type GeoLibreProject } from "@geolibre/core";
import { Gunzip, gzipSync, strFromU8, strToU8 } from "fflate";

export const INLINE_PROJECT_FRAGMENT_KEY = "geolibreProject";
export const INLINE_VIEWER_FRAGMENT_KEY = "geolibreViewerFragment";
/** Hard upper bound on decompressed inline project JSON (64 MiB). */
export const MAX_INLINE_PROJECT_FRAGMENT_BYTES = 64 * 1024 * 1024;

const STREAM_INPUT_CHUNK_BYTES = 4096;

function gunzipBounded(data: Uint8Array, maxBytes: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const stream = new Gunzip((chunk) => {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new Error(`Inline project fragment exceeds ${maxBytes} bytes when decompressed.`);
    }
    chunks.push(chunk.slice());
  });
  if (data.byteLength === 0) {
    stream.push(data, true);
  } else {
    for (let offset = 0; offset < data.byteLength; offset += STREAM_INPUT_CHUNK_BYTES) {
      const end = Math.min(offset + STREAM_INPUT_CHUNK_BYTES, data.byteLength);
      stream.push(data.subarray(offset, end), end >= data.byteLength);
    }
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Encode a redacted project for a URL fragment that is never sent to a server. */
export function encodeInlineProjectFragment(project: GeoLibreProject): string {
  return bytesToBase64Url(gzipSync(strToU8(JSON.stringify(project)), { level: 9 }));
}

export function parseInlineProjectFragment(
  hash: string,
  maxBytes: number = MAX_INLINE_PROJECT_FRAGMENT_BYTES,
): GeoLibreProject | null {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const encoded = params.get(INLINE_PROJECT_FRAGMENT_KEY);
  if (!encoded) return null;
  return parseProject(strFromU8(gunzipBounded(base64UrlToBytes(encoded), maxBytes)));
}

/** Consume an inline payload and restore any viewer hash route it displaced. */
export function consumeInlineProjectFragment(
  locationLike: Pick<Location, "hash" | "pathname" | "search"> = window.location,
  historyLike: Pick<History, "replaceState"> = window.history,
): GeoLibreProject | null {
  if (!new URLSearchParams(locationLike.hash.replace(/^#/, "")).has(INLINE_PROJECT_FRAGMENT_KEY)) {
    return null;
  }
  const hash = locationLike.hash;
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const viewerFragment = params.get(INLINE_VIEWER_FRAGMENT_KEY) ?? "";
  // Remove the potentially large payload before parsing; malformed input must
  // not remain in history or be copied from the address bar.
  historyLike.replaceState(
    null,
    "",
    `${locationLike.pathname}${locationLike.search}${viewerFragment}`,
  );
  return parseInlineProjectFragment(hash);
}
