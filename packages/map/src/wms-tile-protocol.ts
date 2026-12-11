// Custom MapLibre protocol for browser-fetched WMS tiles (`geolibre-web-wms://`).
//
// Some WMS servers (notably UMN MapServer behind a Squid reverse proxy, such as
// wms.gebco.net) can return HTTP 200 OK with `Content-Type: image/png` whose
// body is actually an XML `ServiceExceptionReport`, and cache that broken
// response for weeks. MapLibre hands any non-empty 200 body straight to
// `createImageBitmap`, which rejects with an opaque `EncodingError` ("The image
// could not be decoded") and leaves the tile errored with no retry.
//
// Routing web WMS tiles through this protocol lets us verify the response is a
// decodable raster image, retry once with `cache: "reload"` (sending
// `Cache-Control: no-cache` without triggering a CORS preflight) to bypass
// poisoned browser/proxy caches, and surface the real WMS `ServiceException`
// message when a failure persists.

import {
  describeWmsTileFailure,
  extractWmsServiceException,
  isPermanentWmsException,
  looksLikeImageBytes,
} from "@geolibre/core";
import { addProtocol, type RequestParameters } from "maplibre-gl";
import { hasRegisteredProtocol } from "./protocol-tiles";
import { tileRequestHeadersFor } from "./tile-request-headers";
import { WMS_PROXY_PATH } from "./wms-proxy";

export const WEB_WMS_TILE_PROTOCOL = "geolibre-web-wms";

const TEMPLATE_PLACEHOLDERS = [
  "{bbox-epsg-3857}",
  "{bbox}",
  "{z}",
  "{x}",
  "{y}",
  "{-y}",
  "{quadkey}",
  "{ratio}",
] as const;

/** Error thrown when a WMS tile returns a non-2xx HTTP status or an unreadable body. */
export class WmsTileError extends Error {
  readonly status?: number;
  readonly url: string;

  constructor(message: string, options: { status?: number; url: string }) {
    super(message);
    this.name = "WmsTileError";
    this.url = options.url;
    if (options.status !== undefined) this.status = options.status;
  }
}

function isAllowedInnerWmsUrl(url: string): boolean {
  if (url.startsWith(`${WMS_PROXY_PATH}?`)) return true;
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Wraps an HTTP(S) or dev-proxy WMS tile template in `geolibre-web-wms://`
 * while keeping MapLibre's template placeholders literal so MapLibre expands
 * them before calling the protocol handler. Already-wrapped URLs and other
 * custom protocols (such as the desktop's `geolibre-wms://`) pass through.
 */
export function webWmsTileUrl(tileUrl: string): string {
  if (tileUrl.startsWith(`${WEB_WMS_TILE_PROTOCOL}://`)) return tileUrl;
  if (!/^https?:\/\//i.test(tileUrl) && !tileUrl.startsWith(`${WMS_PROXY_PATH}?`)) {
    return tileUrl;
  }
  let encoded = encodeURIComponent(tileUrl);
  for (const placeholder of TEMPLATE_PLACEHOLDERS) {
    encoded = encoded.replaceAll(encodeURIComponent(placeholder), placeholder);
  }
  return `${WEB_WMS_TILE_PROTOCOL}://tile?url=${encoded}`;
}

/**
 * Extracts and validates the inner HTTP(S) or dev-proxy URL from a
 * `geolibre-web-wms://tile?url=...` request.
 */
export function parseWebWmsTileUrl(requestUrl: string): string {
  let inner: string | null = null;
  try {
    inner = new URL(requestUrl).searchParams.get("url");
  } catch {
    inner = null;
  }
  if (!inner || !isAllowedInnerWmsUrl(inner)) {
    throw new Error("Invalid WMS tile URL.");
  }
  return inner;
}

export interface WebWmsProtocolDependencies {
  fetchImpl?: typeof fetch;
  decodeImage?: ((bytes: ArrayBuffer, contentType: string | null) => Promise<ImageBitmap>) | null;
}

type TileAttemptResult =
  | { kind: "empty"; cacheControl: string | null; expires: string | null }
  | {
      kind: "ok";
      data: ImageBitmap | ArrayBuffer;
      cacheControl: string | null;
      expires: string | null;
    }
  | { kind: "invalid"; buffer: ArrayBuffer; decodeError?: unknown };

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function defaultDecodeImage(bytes: ArrayBuffer, contentType: string | null): Promise<ImageBitmap> {
  const mime =
    contentType && contentType.trim().toLowerCase().startsWith("image/")
      ? contentType.split(";")[0].trim()
      : undefined;
  const blob = mime ? new Blob([bytes], { type: mime }) : new Blob([bytes]);
  return createImageBitmap(blob);
}

/**
 * MapLibre protocol handler for `geolibre-web-wms://` tiles.
 */
export async function webWmsProtocolHandler(
  params: RequestParameters,
  abortController: AbortController,
  deps: WebWmsProtocolDependencies = {},
): Promise<{
  data: ImageBitmap | ArrayBuffer;
  cacheControl?: string | null;
  expires?: string | null;
}> {
  const targetUrl = parseWebWmsTileUrl(params.url);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const decodeImage =
    deps.decodeImage !== undefined
      ? deps.decodeImage
      : typeof createImageBitmap === "function"
        ? defaultDecodeImage
        : null;
  const headers = tileRequestHeadersFor(targetUrl);

  const attempt = async (cache?: RequestCache): Promise<TileAttemptResult> => {
    const init: RequestInit = {
      signal: abortController.signal,
      ...(headers ? { headers } : {}),
      ...(cache ? { cache } : {}),
    };
    const response = await fetchImpl(targetUrl, init);
    const cacheControl = response.headers.get("Cache-Control");
    const expires = response.headers.get("Expires");

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new WmsTileError(
        `AJAXError: ${response.statusText || "HTTP error"} (${response.status}): ${targetUrl}`,
        { status: response.status, url: targetUrl },
      );
    }

    if (response.status === 204) {
      return { kind: "empty", cacheControl, expires };
    }

    const buffer = await response.arrayBuffer();
    if (abortController.signal.aborted) throw createAbortError();
    if (buffer.byteLength === 0) {
      return { kind: "empty", cacheControl, expires };
    }

    if (decodeImage) {
      // Let `createImageBitmap` remain the authority for every browser-supported
      // format (and avoid misclassifying a valid PNG whose `tEXt` chunk contains
      // XML-like text). Exception extraction runs only after decoding fails.
      try {
        const bitmap = await decodeImage(buffer, response.headers.get("Content-Type"));
        if (abortController.signal.aborted) {
          bitmap.close?.();
          throw createAbortError();
        }
        // MapLibre GL JS (pinned at 6.21.0) handles `ImageBitmap` directly in
        // `ImageRequest.doImageRequest` (`isImageBitmap(response.data)`) on the
        // main-thread raster tile loader without re-decoding or worker transfer.
        return { kind: "ok", data: bitmap, cacheControl, expires };
      } catch (error) {
        if (abortController.signal.aborted) throw createAbortError();
        return { kind: "invalid", buffer, decodeError: error };
      }
    }

    if (!looksLikeImageBytes(buffer)) {
      return { kind: "invalid", buffer };
    }

    return { kind: "ok", data: buffer, cacheControl, expires };
  };

  const first = await attempt();
  if (first.kind === "empty") {
    return {
      data: new ArrayBuffer(0),
      cacheControl: first.cacheControl,
      expires: first.expires,
    };
  }
  if (first.kind === "ok") {
    return {
      data: first.data,
      cacheControl: first.cacheControl,
      expires: first.expires,
    };
  }

  const firstFailure = describeWmsTileFailure(first.buffer, first.decodeError);
  // Permanent OGC client-parameter exceptions (LayerNotDefined, InvalidCRS, ...)
  // will not change on reload; report the server's message immediately.
  if (isPermanentWmsException(first.buffer) || abortController.signal.aborted) {
    throw new WmsTileError(firstFailure, { url: targetUrl });
  }

  // Retry once with `cache: "reload"` to bypass poisoned browser or reverse-proxy
  // caches (e.g. MapServer + Squid serving a cached ServiceExceptionReport under
  // image/png) without adding author headers that would trigger a CORS preflight.
  let retry: TileAttemptResult;
  try {
    retry = await attempt("reload");
  } catch (retryError) {
    if (abortController.signal.aborted) throw retryError;
    const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
    const retryStatus = retryError instanceof WmsTileError ? retryError.status : undefined;
    throw new WmsTileError(`${firstFailure} (retry failed: ${retryMessage})`, {
      ...(retryStatus !== undefined ? { status: retryStatus } : {}),
      url: targetUrl,
    });
  }
  if (retry.kind === "empty") {
    return {
      data: new ArrayBuffer(0),
      cacheControl: retry.cacheControl,
      expires: retry.expires,
    };
  }
  if (retry.kind === "ok") {
    return {
      data: retry.data,
      cacheControl: retry.cacheControl,
      expires: retry.expires,
    };
  }

  const retryFailure = describeWmsTileFailure(retry.buffer, retry.decodeError);
  const message =
    extractWmsServiceException(first.buffer) && !extractWmsServiceException(retry.buffer)
      ? `${firstFailure} (retry failed: ${retryFailure})`
      : retryFailure;
  throw new WmsTileError(message, { url: targetUrl });
}

/** Registers the `geolibre-web-wms://` protocol with MapLibre once per page. */
export function ensureWebWmsProtocol(): void {
  if (hasRegisteredProtocol(WEB_WMS_TILE_PROTOCOL)) return;
  addProtocol(WEB_WMS_TILE_PROTOCOL, (params, abortController) =>
    webWmsProtocolHandler(params, abortController),
  );
}

/**
 * Wraps browser-fetched WMS tile templates in `geolibre-web-wms://` so MapLibre
 * validates responses and retries poisoned cached exceptions. Non-WMS layers
 * and already-custom-protocol URLs (like desktop `geolibre-wms://`) pass through.
 */
export function webWmsTiles(layerType: string, tiles: string[]): string[] {
  if (layerType !== "wms") return tiles;
  const wrapped = tiles.map(webWmsTileUrl);
  if (wrapped.some((tile) => tile.startsWith(`${WEB_WMS_TILE_PROTOCOL}://`))) {
    ensureWebWmsProtocol();
  }
  return wrapped;
}
