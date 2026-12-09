/**
 * Per-isolate singleflight request coalescing for cold cache misses.
 *
 * When multiple concurrent requests miss the edge cache for the same canonical
 * resource, only the first request fetches upstream. Bounded responses are
 * buffered into an in-memory Uint8Array so every waiting caller receives an
 * independent Response without teeing or sharing a live upstream ReadableStream
 * across Cloudflare Workers requests.
 */

const MAX_IN_FLIGHT_KEYS = 256;
export const DEFAULT_COALESCE_MAX_BYTES = 4 * 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export interface CoalescedResponseSnapshot {
  status: number;
  headers: Array<[string, string]>;
  body: Uint8Array | null;
}

type BufferedResult =
  | { kind: "buffered"; snapshot: CoalescedResponseSnapshot }
  | { kind: "bypass" };

const inFlight = new Map<string, Promise<unknown>>();

/** Return the current number of active in-flight coalescing keys (diagnostics/tests). */
export function inFlightCoalesceCount(): number {
  return inFlight.size;
}

/**
 * Deduplicate concurrent calls sharing the same key. The map entry is always
 * removed when the in-flight promise settles (success or error) so failures
 * never stick for subsequent requests.
 */
export function coalesce<T>(key: string, producer: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) return existing;

  if (inFlight.size >= MAX_IN_FLIGHT_KEYS) {
    return producer();
  }

  let promise: Promise<T> | undefined;
  promise = (async () => {
    try {
      return await producer();
    } finally {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key);
      }
    }
  })();

  inFlight.set(key, promise);
  return promise;
}

/** Materialize a fresh, independent Response from a buffered snapshot. */
export function snapshotToResponse(snapshot: CoalescedResponseSnapshot): Response {
  const body = NULL_BODY_STATUSES.has(snapshot.status) ? null : snapshot.body;
  return new Response(body, {
    status: snapshot.status,
    headers: new Headers(snapshot.headers),
  });
}

/** Build a reusable buffered snapshot from bytes, text, or a null body. */
export function responseSnapshot(
  body: Uint8Array | string | null,
  status: number,
  headers: HeadersInit,
): CoalescedResponseSnapshot {
  const bytes =
    body === null
      ? null
      : typeof body === "string"
        ? new TextEncoder().encode(body)
        : body;
  const headerEntries: Array<[string, string]> = [];
  new Headers(headers).forEach((value, name) => {
    headerEntries.push([name, value]);
  });
  return { status, headers: headerEntries, body: bytes };
}

/**
 * Coalesce concurrent requests whose handler already produces a bounded
 * buffered snapshot (such as live-feeds and CCTV routes).
 */
export async function coalesceSnapshot(
  key: string,
  producer: () => Promise<CoalescedResponseSnapshot>,
): Promise<Response> {
  const snapshot = await coalesce(key, producer);
  return snapshotToResponse(snapshot);
}

/**
 * Re-emit already-read prefix chunks followed by the remaining upstream reader
 * so the leader request can stream an oversized response without re-fetching.
 */
function prependChunksToReader(
  prefix: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < prefix.length) {
        controller.enqueue(prefix[index++]);
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/**
 * Coalesce concurrent cold fetches for routes that return a streamed Response.
 *
 * Responses up to `maxBytes` are buffered once and served independently to
 * every concurrent waiter. Responses larger than `maxBytes` bypass buffering:
 * the leader streams the response directly without re-fetching, while any
 * concurrent followers perform their own uncoalesced streaming fetch.
 */
export async function coalesceStreamedResponse(
  key: string,
  producer: () => Promise<Response>,
  options: {
    maxBytes?: number;
    onBuffered?: (response: Response) => void;
    onStreamError?: () => Response;
  } = {},
): Promise<Response> {
  const maxBytes = options.maxBytes ?? DEFAULT_COALESCE_MAX_BYTES;
  const existing = inFlight.get(key) as Promise<BufferedResult> | undefined;
  if (existing) {
    const result = await existing;
    if (result.kind === "buffered") {
      return snapshotToResponse(result.snapshot);
    }
    return producer();
  }

  if (inFlight.size >= MAX_IN_FLIGHT_KEYS) {
    return producer();
  }

  let leaderDirectResponse: Response | null = null;
  let sharedPromise: Promise<BufferedResult> | undefined;
  sharedPromise = (async () => {
    try {
      const response = await producer();
      if (!response.body || NULL_BODY_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const snapshot = responseSnapshot(null, response.status, response.headers);
        options.onBuffered?.(snapshotToResponse(snapshot));
        return { kind: "buffered", snapshot };
      }

      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        leaderDirectResponse = response;
        return { kind: "bypass" };
      }

      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            chunks.push(value);
            leaderDirectResponse = new Response(prependChunksToReader(chunks, reader), {
              status: response.status,
              headers: response.headers,
            });
            return { kind: "bypass" };
          }
          chunks.push(value);
        }
      } catch (err) {
        await reader.cancel().catch(() => undefined);
        if (options.onStreamError) {
          const fallback = options.onStreamError();
          const body = fallback.body ? new Uint8Array(await fallback.arrayBuffer()) : null;
          return {
            kind: "buffered",
            snapshot: responseSnapshot(body, fallback.status, fallback.headers),
          };
        }
        throw err;
      }

      const body = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const snapshot = responseSnapshot(body, response.status, response.headers);
      options.onBuffered?.(snapshotToResponse(snapshot));
      return { kind: "buffered", snapshot };
    } finally {
      if (inFlight.get(key) === sharedPromise) {
        inFlight.delete(key);
      }
    }
  })();

  inFlight.set(key, sharedPromise);
  const result = await sharedPromise;
  if (result.kind === "buffered") {
    return snapshotToResponse(result.snapshot);
  }
  return leaderDirectResponse ?? producer();
}
