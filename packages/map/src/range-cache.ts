/**
 * Pluggable byte-range cache for remote PMTiles and Cloud-Optimized GeoTIFF
 * (COG) HTTP Range reads.
 *
 * `@geolibre/map` stays storage-agnostic so headless/Node consumers have no
 * browser dependency, while the desktop/web app installs an OPFS-backed
 * {@link ByteRangeCache} on startup via {@link setByteRangeCache}.
 */

/** Cached payload + HTTP metadata for one byte range. */
export interface ByteRangeCacheEntry {
  readonly data: ArrayBuffer;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly contentRange?: string;
  readonly contentType?: string;
}

/** Optional metadata persisted alongside a cached byte range. */
export interface ByteRangeCacheMeta {
  readonly etag?: string;
  readonly lastModified?: string;
  readonly contentRange?: string;
  readonly contentType?: string;
  readonly mimeType?: string;
}

/** Async byte-range cache interface (typically backed by OPFS `"tiles"` bucket). */
export interface ByteRangeCache {
  /**
   * Optional policy predicate invoked before reading or writing a URL's ranges
   * (e.g. to exclude URLs whose credentials are injected downstream by a
   * global `fetch` wrapper such as Earthdata relay auth).
   */
  shouldCache?(url: string): boolean;
  get(url: string, offset: number, length: number): Promise<ByteRangeCacheEntry | null>;
  put(
    url: string,
    offset: number,
    length: number,
    data: ArrayBuffer,
    meta?: ByteRangeCacheMeta,
  ): Promise<void>;
  delete?(url: string, offset: number, length: number): Promise<void>;
}

/** Maximum single range response size eligible for persistent caching (4 MB). */
export const MAX_CACHED_BYTE_RANGE_BYTES = 4 * 1024 * 1024;

let activeByteRangeCache: ByteRangeCache | null = null;

/** Register (or clear with `null`) the process-wide byte-range cache. */
export function setByteRangeCache(cache: ByteRangeCache | null): void {
  activeByteRangeCache = cache;
}

/** Return the currently installed byte-range cache, or `null` when disabled. */
export function getByteRangeCache(): ByteRangeCache | null {
  return activeByteRangeCache;
}

/** Parse a single-range `Range: bytes=<start>-<end>` HTTP header value. */
export function parseHttpByteRangeHeader(
  rawHeader: string | null | undefined,
): { start: number; end: number; length: number } | null {
  if (!rawHeader) return null;
  const match = /^bytes=(\d+)-(\d+)$/i.exec(rawHeader.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
    return null;
  }
  const length = end - start + 1;
  if (!Number.isSafeInteger(length) || length <= 0) {
    return null;
  }
  return { start, end, length };
}

const CREDENTIAL_QUERY_PARAMS = new Set([
  "token",
  "access_token",
  "id_token",
  "api_key",
  "apikey",
  "auth",
  "jwt",
  "sig",
  "signature",
  "sas",
  "x-amz-signature",
  "x-amz-security-token",
  "x-amz-credential",
  "x-goog-signature",
  "x-goog-credential",
]);

/**
 * True when a request is known to be anonymous (no auth headers, no explicit
 * `credentials: "include"`, no presigned/tokenized query parameters, and not a
 * same-origin browser request that would implicitly attach cookies under
 * `fetch`'s default `"same-origin"` policy).
 */
export function isAnonymousCacheableRequest(
  url: string,
  init?: { headers?: HeadersInit; credentials?: RequestCredentials },
): boolean {
  if (hasSensitiveAuthHeaders(init?.headers)) return false;
  if (init?.credentials === "include") return false;
  let parsedUrl: URL | null = null;
  try {
    const baseHref =
      typeof globalThis !== "undefined" &&
      "location" in globalThis &&
      globalThis.location &&
      typeof globalThis.location.href === "string"
        ? globalThis.location.href
        : "https://geolibre.invalid/";
    parsedUrl = new URL(url, baseHref);
  } catch {
    return false;
  }
  for (const key of parsedUrl.searchParams.keys()) {
    if (CREDENTIAL_QUERY_PARAMS.has(key.toLowerCase())) {
      return false;
    }
  }
  if (init?.credentials !== "omit") {
    const locationLike =
      typeof globalThis !== "undefined" &&
      "location" in globalThis &&
      globalThis.location &&
      typeof globalThis.location.origin === "string"
        ? globalThis.location
        : null;
    if (
      locationLike &&
      locationLike.origin !== "null" &&
      parsedUrl.origin === locationLike.origin
    ) {
      return false;
    }
  }
  return true;
}

/** True when a response's `Cache-Control` header allows client-side persistence. */
export function isResponseCacheable(cacheControl: string | null | undefined): boolean {
  if (!cacheControl) return true;
  return !/\bno-store\b/i.test(cacheControl) && !/\bprivate\b/i.test(cacheControl);
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (!signal?.aborted) return;
  if (signal.reason !== undefined) {
    throw signal.reason;
  }
  throw new DOMException("The operation was aborted.", "AbortError");
}

/**
 * True when request headers carry authentication credentials that must not be
 * written into a shared client-side range cache.
 */
export function hasSensitiveAuthHeaders(headers?: HeadersInit): boolean {
  if (!headers) return false;
  const isSensitive = (name: string): boolean => {
    const lower = name.toLowerCase();
    return lower === "authorization" || lower === "cookie" || lower === "x-api-key";
  };
  if (headers instanceof Headers) {
    for (const [key, value] of headers.entries()) {
      if (value && isSensitive(key)) return true;
    }
    return false;
  }
  if (Array.isArray(headers)) {
    return headers.some(([key, value]) => Boolean(value) && isSensitive(key));
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value && isSensitive(key)) return true;
  }
  return false;
}

function readHeaderValue(headers: HeadersInit | undefined, targetName: string): string | null {
  if (!headers) return null;
  const lower = targetName.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(targetName);
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (key.toLowerCase() === lower) return value;
    }
    return null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

/** Minimal `geotiff` `BaseResponse`-compatible response object. */
export interface CogClientResponseLike {
  readonly ok: boolean;
  readonly status: number;
  getHeader(name: string): string | undefined;
  getData(): Promise<ArrayBuffer>;
}

/** Minimal `geotiff` `BaseClient`-compatible range client. */
export interface CogRangeClientLike {
  readonly url: string;
  request(options?: RequestInit): Promise<CogClientResponseLike>;
}

/**
 * Create a `geotiff.js` `BaseClient`-compatible HTTP client that transparently
 * caches HTTP 206 byte ranges through a {@link ByteRangeCache} (such as OPFS)
 * and gracefully falls back to plain `fetch` on any cache miss or error.
 */
export function createCachedCogRangeClient(
  url: string,
  options?: {
    cache?: ByteRangeCache | null;
    fetchImpl?: typeof fetch;
    maxCachedBytes?: number;
  },
): CogRangeClientLike {
  const fetchFn = options?.fetchImpl ?? fetch;
  const maxCachedBytes = options?.maxCachedBytes ?? MAX_CACHED_BYTE_RANGE_BYTES;
  // Bind all reads for this open COG client to one confirmed server validator
  // (`ETag` or `Last-Modified`). The first request always revalidates with the
  // server (sending `If-None-Match` for ETags or `If-Modified-Since` for dates)
  // so an open COG can never mix a stale cached header with v2 raster tiles.
  type Validator = { readonly kind: "etag" | "last-modified"; readonly value: string };
  let sessionRevalidated = false;
  let sessionValidator: Validator | null = null;

  const validatorsMatch = (a: Validator | null, b: Validator | null): boolean =>
    a !== null && b !== null && a.kind === b.kind && a.value === b.value;

  const validatorFromEntry = (entry: ByteRangeCacheEntry): Validator | null => {
    if (entry.etag) return { kind: "etag", value: entry.etag };
    if (entry.lastModified) return { kind: "last-modified", value: entry.lastModified };
    return null;
  };

  const validatorFromResponse = (res: Response): Validator | null => {
    const etag = res.headers.get("etag");
    if (etag) return { kind: "etag", value: etag };
    const lastModified = res.headers.get("last-modified");
    if (lastModified) return { kind: "last-modified", value: lastModified };
    return null;
  };

  const buildCachedResponse = (
    parsedRange: { start: number; end: number; length: number },
    cached: ByteRangeCacheEntry,
  ): CogClientResponseLike => {
    const actualEnd = parsedRange.start + Math.max(0, cached.data.byteLength - 1);
    const fallbackRange = `bytes ${parsedRange.start}-${actualEnd}/*`;
    const contentRange = cached.contentRange ?? fallbackRange;
    const contentType = cached.contentType ?? "application/octet-stream";
    const cachedBytes = cached.data;
    return {
      ok: true,
      status: 206,
      getHeader(name: string): string | undefined {
        switch (name.toLowerCase()) {
          case "content-range":
            return contentRange;
          case "content-length":
            return String(cachedBytes.byteLength);
          case "content-type":
            return contentType;
          case "accept-ranges":
            return "bytes";
          case "etag":
            return cached.etag;
          case "last-modified":
            return cached.lastModified;
          default:
            return undefined;
        }
      },
      async getData(): Promise<ArrayBuffer> {
        return cachedBytes.slice(0);
      },
    };
  };

  return {
    url,
    async request(init: RequestInit = {}): Promise<CogClientResponseLike> {
      throwIfAborted(init.signal);
      const cache = options?.cache !== undefined ? options.cache : getByteRangeCache();
      const rangeHeader = readHeaderValue(init.headers, "range");
      const parsedRange = parseHttpByteRangeHeader(rangeHeader);
      const cacheEligible =
        cache !== null &&
        parsedRange !== null &&
        parsedRange.length > 0 &&
        parsedRange.length <= maxCachedBytes &&
        isAnonymousCacheableRequest(url, {
          headers: init.headers,
          credentials: init.credentials,
        }) &&
        (cache.shouldCache ? cache.shouldCache(url) : true);

      let cached: ByteRangeCacheEntry | null = null;
      if (cacheEligible && cache && parsedRange) {
        try {
          cached = await cache.get(url, parsedRange.start, parsedRange.length);
        } catch {
          cached = null;
        }
        throwIfAborted(init.signal);
        // Once the open COG's archive version is established, serve cached
        // ranges directly only when their validator matches the session version.
        if (cached && sessionRevalidated && sessionValidator !== null) {
          if (validatorsMatch(validatorFromEntry(cached), sessionValidator)) {
            return buildCachedResponse(parsedRange, cached);
          }
          cached = null;
        }
      }

      // First request on this open COG revalidates against the server; when we
      // already have a cached validator, attach the matching conditional header
      // (`If-None-Match` for ETag, `If-Modified-Since` for Last-Modified).
      const requestHeaders = new Headers(init.headers ?? undefined);
      const cachedValidator = !sessionRevalidated && cached ? validatorFromEntry(cached) : null;
      const revalidatingValidator =
        cachedValidator &&
        ((cachedValidator.kind === "etag" && !requestHeaders.has("if-none-match")) ||
          (cachedValidator.kind === "last-modified" && !requestHeaders.has("if-modified-since")))
          ? cachedValidator
          : null;
      if (revalidatingValidator) {
        requestHeaders.set(
          revalidatingValidator.kind === "etag" ? "If-None-Match" : "If-Modified-Since",
          revalidatingValidator.value,
        );
      }

      const fetchUnconditional = async (): Promise<Response> => {
        throwIfAborted(init.signal);
        const plainHeaders = new Headers(init.headers ?? undefined);
        return fetchFn(url, {
          headers: plainHeaders,
          signal: init.signal,
          ...(init.credentials !== undefined ? { credentials: init.credentials } : {}),
        });
      };

      let response: Response;
      if (revalidatingValidator) {
        try {
          response = await fetchFn(url, {
            headers: requestHeaders,
            signal: init.signal,
            ...(init.credentials !== undefined ? { credentials: init.credentials } : {}),
          });
          // Some CORS-restricted object stores reject conditional preflights
          // or return non-304 errors; retry live without our conditional header.
          if (response.status !== 304 && !response.ok) {
            response = await fetchUnconditional();
          }
        } catch (error) {
          throwIfAborted(init.signal);
          if (error instanceof Error && error.name === "AbortError") {
            throw error;
          }
          response = await fetchUnconditional();
        }
      } else {
        response = await fetchUnconditional();
      }

      if (response.status === 304 && revalidatingValidator && cached && parsedRange) {
        sessionRevalidated = true;
        sessionValidator = validatorFromResponse(response) ?? revalidatingValidator;
        return buildCachedResponse(parsedRange, cached);
      }

      const responseValidator = validatorFromResponse(response);
      if (!sessionRevalidated && response.ok) {
        sessionRevalidated = true;
        sessionValidator = responseValidator;
      } else if (
        sessionRevalidated &&
        sessionValidator !== null &&
        responseValidator !== null &&
        !validatorsMatch(responseValidator, sessionValidator)
      ) {
        // Archive changed upstream while this reader was open: fail fast so
        // callers never decode v2 bytes using v1 IFD offsets.
        throw new Error(
          `COG archive changed while open (expected ${sessionValidator.kind} ${sessionValidator.value}, got ${responseValidator.kind} ${responseValidator.value}).`,
        );
      }

      let cachedPayloadPromise: Promise<ArrayBuffer> | null = null;
      const getData = (): Promise<ArrayBuffer> => {
        if (!cachedPayloadPromise) {
          cachedPayloadPromise = response.arrayBuffer().then((buffer) => {
            // Only persist bytes when this response explicitly provides a
            // validator matching the open COG's established session validator.
            const validatorConsistent =
              responseValidator !== null &&
              (sessionValidator === null || validatorsMatch(responseValidator, sessionValidator));
            if (
              cacheEligible &&
              cache &&
              parsedRange &&
              validatorConsistent &&
              response.status === 206 &&
              buffer.byteLength > 0 &&
              buffer.byteLength <= maxCachedBytes
            ) {
              const contentType = response.headers.get("content-type") ?? undefined;
              // Never cache multipart/byteranges or private/no-store responses.
              if (
                isResponseCacheable(response.headers.get("cache-control")) &&
                !contentType?.toLowerCase().includes("multipart/byteranges")
              ) {
                void cache
                  .put(url, parsedRange.start, parsedRange.length, buffer.slice(0), {
                    ...(responseValidator.kind === "etag"
                      ? { etag: responseValidator.value }
                      : { lastModified: responseValidator.value }),
                    contentRange: response.headers.get("content-range") ?? undefined,
                    contentType,
                    mimeType: "image/tiff",
                  })
                  .catch(() => undefined);
              }
            }
            return buffer;
          });
        }
        return cachedPayloadPromise;
      };

      return {
        ok: response.ok,
        status: response.status,
        getHeader(name: string): string | undefined {
          return response.headers.get(name) ?? undefined;
        },
        getData,
      };
    },
  };
}
