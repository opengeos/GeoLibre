export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  // Allow the Range request header (the /pmtiles route needs it) and expose the
  // response headers a range reader relies on. Harmless for the tile routes.
  "access-control-allow-headers": "content-type, range",
  "access-control-expose-headers": "content-range, content-length, etag, accept-ranges",
  "access-control-max-age": "86400",
};

export const OVERPASS_UPSTREAM_HEADER = "x-overpass-upstream";

export const OVERPASS_CORS_HEADERS: Record<string, string> = {
  ...CORS_HEADERS,
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-expose-headers": `${CORS_HEADERS["access-control-expose-headers"]}, ${OVERPASS_UPSTREAM_HEADER}`,
};

/**
 * Whether an `Origin` header may use origin-gated service proxy routes.
 * Allowed:
 * - production web app on `*.geolibre.app` (any subdomain, plus the apex)
 * - Cloudflare Pages deploy previews (`*.geolibre-preview.pages.dev`)
 * - desktop webview (`tauri://localhost`, `http(s)://tauri.localhost`)
 * - local dev on `localhost` / `127.0.0.1`
 */
export function isAllowedProxyOrigin(origin: string | null): boolean {
  if (!origin) return false;
  let hostname: string;
  let protocol: string;
  try {
    ({ hostname, protocol } = new URL(origin));
  } catch {
    return false;
  }
  if (protocol === "tauri:" && hostname === "localhost") return true;
  if ((protocol === "http:" || protocol === "https:") && hostname === "tauri.localhost") {
    return true;
  }
  if (protocol === "https:") {
    if (hostname === "geolibre.app" || hostname.endsWith(".geolibre.app")) {
      return true;
    }
    if (hostname.endsWith(".geolibre-preview.pages.dev")) return true;
  }
  if (
    (protocol === "http:" || protocol === "https:") &&
    (hostname === "localhost" || hostname === "127.0.0.1")
  ) {
    return true;
  }
  return false;
}

/**
 * Image elements use `no-cors` mode and normally send `Referer`, not `Origin`.
 * Prefer Origin when present so an untrusted caller cannot hide behind a forged
 * allowed referrer; only fall back for the header shape produced by `<img>`.
 */
export function isAllowedProxyImageRequest(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin) return isAllowedProxyOrigin(origin);
  return isAllowedProxyOrigin(request.headers.get("referer"));
}

/**
 * Build a canonical queryless GET cache-key Request from `request.url`.
 * Drops query parameters, fragments, and incoming request headers so arbitrary
 * query strings like `?cb=1` cannot bypass Cloudflare's Cache API.
 */
export function canonicalCacheKey(request: Request, canonicalPathname?: string): Request {
  const url = new URL(request.url);
  url.search = "";
  url.hash = "";
  if (canonicalPathname !== undefined) {
    url.pathname = canonicalPathname;
  }
  return new Request(url.toString(), { method: "GET" });
}

/** Read a bounded UTF-8 request body, returning null if it exceeds `limit`. */
export async function readRequestBodyWithLimit(
  request: Request,
  limit: number,
): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let byteLength = 0;
  let body = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    byteLength += value.byteLength;
    if (byteLength > limit) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(value, { stream: true });
  }
  return body + decoder.decode();
}

export interface ReadResponseBytesOptions {
  /** Called before buffering additional bytes; returning false aborts and cancels the stream. */
  reserve?: (deltaBytes: number) => boolean;
  /** Called to release reserved bytes on abort, error, or over-declared Content-Length. */
  release?: (bytes: number) => void;
}

/** Read an upstream response defensively without letting stream errors escape. */
export async function readResponseBytesWithLimit(
  response: Response,
  limit: number,
  options?: ReadResponseBytesOptions,
): Promise<Uint8Array | null> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  let reserved = 0;
  if (Number.isFinite(declaredLength) && declaredLength > 0 && options?.reserve) {
    if (!options.reserve(declaredLength)) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    reserved = declaredLength;
  }
  const stream = response.body;
  if (!stream) {
    if (reserved > 0) options?.release?.(reserved);
    return new Uint8Array(0);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > limit) {
        await reader.cancel().catch(() => undefined);
        if (reserved > 0) options?.release?.(reserved);
        return null;
      }
      if (options?.reserve && byteLength > reserved) {
        const delta = byteLength - reserved;
        if (!options.reserve(delta)) {
          await reader.cancel().catch(() => undefined);
          if (reserved > 0) options?.release?.(reserved);
          return null;
        }
        reserved += delta;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    if (reserved > 0) options?.release?.(reserved);
    return null;
  }
  if (reserved > byteLength) {
    options?.release?.(reserved - byteLength);
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** Clear the upstream deadline only once its response body closes or is cancelled. */
export function streamWithTimeoutCleanup(
  body: ReadableStream,
  timeout: ReturnType<typeof setTimeout>,
): ReadableStream {
  const reader = body.getReader();
  const finish = () => clearTimeout(timeout);
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
}
