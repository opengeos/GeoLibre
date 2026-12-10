/**
 * Per-isolate singleflight request coalescing for cold cache misses.
 *
 * When multiple concurrent requests miss the edge cache for the same canonical
 * resource, only the first request fetches upstream. Bounded responses are
 * buffered into an in-memory Uint8Array so every waiting caller receives an
 * independent Response without teeing or sharing a live upstream ReadableStream
 * across Cloudflare Workers requests.
 */

import { readResponseBytesWithLimit } from "./shared";

const MAX_IN_FLIGHT_KEYS = 256;
export const DEFAULT_COALESCE_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Isolate-wide byte budget across all concurrently buffered coalesced responses
 * and retained bypass prefixes. Keeps worst-case memory (including temporary
 * concatenation/copy headroom) comfortably below Cloudflare Workers' 128 MiB
 * isolate ceiling.
 */
export const MAX_IN_FLIGHT_BUFFER_BYTES = 24 * 1024 * 1024;
/** Default deadline for reading a coalesced buffered body to completion. */
export const DEFAULT_COALESCE_BODY_TIMEOUT_MS = 30_000;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export interface CoalescedResponseSnapshot {
  status: number;
  headers: Array<[string, string]>;
  body: Uint8Array | null;
}

export type CoalesceBypassReason = "max-bytes" | "budget-full" | "max-keys";

type BufferedResult =
  | { kind: "buffered"; snapshot: CoalescedResponseSnapshot }
  | { kind: "bypass"; reason: CoalesceBypassReason };

const inFlight = new Map<string, Promise<unknown>>();
let inFlightReservedBytes = 0;

/** Return the current number of active in-flight coalescing keys (diagnostics/tests). */
export function inFlightCoalesceCount(): number {
  return inFlight.size;
}

/** Return the aggregate bytes currently reserved across in-flight buffers (diagnostics/tests). */
export function inFlightCoalesceBytes(): number {
  return inFlightReservedBytes;
}

function releaseReservedBytes(bytes: number): void {
  if (bytes <= 0) return;
  inFlightReservedBytes = Math.max(0, inFlightReservedBytes - bytes);
}

/**
 * Attempt to reserve `bytes` from the isolate-wide in-flight buffer budget.
 * Returns false without mutating the counter if the reservation would exceed
 * `budgetBytes` (defaults to `MAX_IN_FLIGHT_BUFFER_BYTES`).
 */
export function tryReserveInFlightBytes(
  bytes: number,
  budgetBytes = MAX_IN_FLIGHT_BUFFER_BYTES,
): boolean {
  if (bytes <= 0) return true;
  if (inFlightReservedBytes + bytes > budgetBytes) return false;
  inFlightReservedBytes += bytes;
  return true;
}

/** Release previously reserved bytes back to the isolate-wide buffer budget. */
export function releaseInFlightBytes(bytes: number): void {
  releaseReservedBytes(bytes);
}

export interface SnapshotBudget {
  readonly budgetBytes: number;
  readonly reservedBytes: number;
  /** Reserve `bytes` against this snapshot's isolate-wide budget. */
  tryReserve(bytes: number): boolean;
  /** Read a Response body bounded by both `limit` and the isolate-wide budget. */
  readResponseBytes(response: Response, limit: number): Promise<Uint8Array | null>;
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
    // Defer execution by one microtask so `inFlight.set(key, promise)` runs
    // before any synchronous throw inside a non-async producer reaches finally.
    await Promise.resolve();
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
    body === null ? null : typeof body === "string" ? new TextEncoder().encode(body) : body;
  const headerEntries: Array<[string, string]> = [];
  new Headers(headers).forEach((value, name) => {
    headerEntries.push([name, value]);
  });
  return { status, headers: headerEntries, body: bytes };
}

/**
 * Coalesce concurrent requests whose handler produces a bounded buffered
 * snapshot (such as live-feeds and CCTV routes), charging every buffered body
 * against the shared isolate-wide byte budget for the lifetime of the
 * in-flight call.
 */
export async function coalesceSnapshot(
  key: string,
  producer: (budget: SnapshotBudget) => Promise<CoalescedResponseSnapshot>,
  options: { budgetBytes?: number } = {},
): Promise<Response> {
  const budgetBytes = options.budgetBytes ?? MAX_IN_FLIGHT_BUFFER_BYTES;
  const snapshot = await coalesce(key, async () => {
    let reserved = 0;
    const reserve = (delta: number): boolean => {
      if (delta <= 0) return true;
      if (!tryReserveInFlightBytes(delta, budgetBytes)) return false;
      reserved += delta;
      return true;
    };
    const release = (bytes: number): void => {
      const toRelease = Math.min(bytes, reserved);
      if (toRelease <= 0) return;
      reserved -= toRelease;
      releaseInFlightBytes(toRelease);
    };
    const budget: SnapshotBudget = {
      budgetBytes,
      get reservedBytes() {
        return reserved;
      },
      tryReserve: reserve,
      readResponseBytes: (response, limit) =>
        readResponseBytesWithLimit(response, limit, { reserve, release }),
    };
    try {
      return await producer(budget);
    } finally {
      releaseInFlightBytes(reserved);
      reserved = 0;
    }
  });
  return snapshotToResponse(snapshot);
}

/**
 * Re-emit already-read prefix chunks followed by the remaining upstream reader
 * so the leader request can stream an oversized response without re-fetching.
 * Clears each prefix slot as it is emitted and releases the transferred byte
 * reservation incrementally as chunks drain or immediately on cancel/error.
 */
function prependChunksToReader(
  prefix: Array<Uint8Array | undefined>,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onBytesReleased: (bytes: number) => void,
): ReadableStream<Uint8Array> {
  let index = 0;
  const releaseRemaining = () => {
    let remaining = 0;
    while (index < prefix.length) {
      const chunk = prefix[index];
      prefix[index] = undefined;
      index += 1;
      if (chunk) remaining += chunk.byteLength;
    }
    if (remaining > 0) onBytesReleased(remaining);
  };

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (index < prefix.length) {
          const chunk = prefix[index];
          prefix[index] = undefined;
          index += 1;
          if (chunk) {
            onBytesReleased(chunk.byteLength);
            controller.enqueue(chunk);
            return;
          }
        }
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          releaseRemaining();
          throw err;
        }
      },
      async cancel(reason) {
        releaseRemaining();
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Coalesce concurrent cold fetches for routes that return a streamed Response.
 *
 * Responses up to `maxBytes` (and within the isolate-wide aggregate byte
 * budget) are buffered once under a bounded body-read deadline and served
 * independently to every concurrent waiter. Responses that exceed `maxBytes` or
 * exhaust the aggregate budget bypass buffering: the leader streams directly
 * without re-fetching (clearing the buffered-read deadline while keeping any
 * retained prefix bytes accounted for until drained or cancelled), while any
 * concurrent followers perform their own uncoalesced streaming fetch.
 */
export async function coalesceStreamedResponse(
  key: string,
  producer: (signal?: AbortSignal) => Promise<Response>,
  options: {
    maxBytes?: number;
    estimatedBytes?: number;
    budgetBytes?: number;
    bodyTimeoutMs?: number;
    onBuffered?: (response: Response) => void;
    /**
     * Called on the leader or upfront-bypass path when a response streams
     * directly without buffering (for example, to tee a clone into the edge
     * cache via `ctx.waitUntil`). Receives the bypass reason so callers can
     * skip cloning when the isolate memory budget is already full.
     */
    onBypass?: (response: Response, reason: CoalesceBypassReason) => void;
    onStreamError?: () => Response;
  } = {},
): Promise<Response> {
  const maxBytes = options.maxBytes ?? DEFAULT_COALESCE_MAX_BYTES;
  const budgetBytes = options.budgetBytes ?? MAX_IN_FLIGHT_BUFFER_BYTES;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_COALESCE_BODY_TIMEOUT_MS;
  const existing = inFlight.get(key) as Promise<BufferedResult> | undefined;
  if (existing) {
    const result = await existing;
    if (result.kind === "buffered") {
      return snapshotToResponse(result.snapshot);
    }
    return producer(undefined);
  }

  const upfrontBytes = Math.max(0, options.estimatedBytes ?? 0);
  const budgetExhaustedUpfront =
    inFlightReservedBytes + upfrontBytes > budgetBytes ||
    (upfrontBytes === 0 && inFlightReservedBytes >= budgetBytes);
  const exceedsMaxUpfront = upfrontBytes > maxBytes;
  const maxKeysReached = inFlight.size >= MAX_IN_FLIGHT_KEYS;
  if (budgetExhaustedUpfront || exceedsMaxUpfront || maxKeysReached) {
    const reason: CoalesceBypassReason = budgetExhaustedUpfront
      ? "budget-full"
      : exceedsMaxUpfront
        ? "max-bytes"
        : "max-keys";
    const direct = await producer(undefined);
    options.onBypass?.(direct, reason);
    return direct;
  }

  let reserved = upfrontBytes;
  inFlightReservedBytes += upfrontBytes;

  const tryReserveDelta = (neededTotal: number): boolean => {
    if (neededTotal <= reserved) return true;
    const delta = neededTotal - reserved;
    if (inFlightReservedBytes + delta > budgetBytes) return false;
    inFlightReservedBytes += delta;
    reserved += delta;
    return true;
  };

  let leaderDirectResponse: Response | null = null;
  let sharedPromise: Promise<BufferedResult> | undefined;
  sharedPromise = (async () => {
    // Defer execution so `inFlight.set(key, sharedPromise)` always runs before
    // any synchronous throw inside a non-async producer reaches finally.
    await Promise.resolve();
    const bodyController = new AbortController();
    const bodyTimer = setTimeout(
      () => bodyController.abort(new DOMException("Coalesced body read timed out", "TimeoutError")),
      bodyTimeoutMs,
    );
    try {
      const response = await producer(bodyController.signal);
      if (!response.body || NULL_BODY_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const snapshot = responseSnapshot(null, response.status, response.headers);
        options.onBuffered?.(snapshotToResponse(snapshot));
        return { kind: "buffered", snapshot };
      }

      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength >= 0) {
        const exceedsMax = declaredLength > maxBytes;
        const exceedsBudget =
          declaredLength > reserved &&
          inFlightReservedBytes + (declaredLength - reserved) > budgetBytes;
        if (exceedsMax || exceedsBudget) {
          leaderDirectResponse = response;
          return { kind: "bypass", reason: exceedsBudget ? "budget-full" : "max-bytes" };
        }
        tryReserveDelta(declaredLength);
      }

      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          const exceedsMax = total > maxBytes;
          const exceedsBudget =
            total > reserved && inFlightReservedBytes + (total - reserved) > budgetBytes;
          if (exceedsMax || exceedsBudget) {
            chunks.push(value);
            // Keep the full retained prefix charged to the isolate budget until
            // the leader's consumer drains or cancels the returned stream.
            const retainedDelta = total - reserved;
            if (retainedDelta > 0) {
              inFlightReservedBytes += retainedDelta;
            } else if (retainedDelta < 0) {
              releaseReservedBytes(-retainedDelta);
            }
            reserved = 0;
            leaderDirectResponse = new Response(
              prependChunksToReader(chunks, reader, releaseReservedBytes),
              {
                status: response.status,
                headers: response.headers,
              },
            );
            return { kind: "bypass", reason: exceedsBudget ? "budget-full" : "max-bytes" };
          }
          tryReserveDelta(total);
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

      let body: Uint8Array;
      if (chunks.length === 0) {
        body = new Uint8Array(0);
      } else if (chunks.length === 1) {
        body = chunks[0];
      } else {
        body = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      const snapshot = responseSnapshot(body, response.status, response.headers);
      options.onBuffered?.(snapshotToResponse(snapshot));
      return { kind: "buffered", snapshot };
    } finally {
      clearTimeout(bodyTimer);
      releaseReservedBytes(reserved);
      reserved = 0;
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
  const direct = leaderDirectResponse ?? (await producer(undefined));
  options.onBypass?.(direct, result.reason);
  return direct;
}
