import type { LayerConnection } from "./types";

/** Shortest allowed layer auto-refresh interval, in seconds. */
export const MIN_LAYER_REFRESH_INTERVAL_SECONDS = 1;

/**
 * Longest allowed layer auto-refresh interval, in seconds (24 hours).
 * Stays well below the 32-bit signed millisecond ceiling (`2_147_483_647` ms)
 * where browser `setInterval` timers overflow to 1 ms.
 */
export const MAX_LAYER_REFRESH_INTERVAL_SECONDS = 86_400;

/** Shortest allowed layer auto-refresh interval, in milliseconds. */
export const MIN_LAYER_REFRESH_INTERVAL_MS = MIN_LAYER_REFRESH_INTERVAL_SECONDS * 1_000;

/** Longest allowed layer auto-refresh interval, in milliseconds. */
export const MAX_LAYER_REFRESH_INTERVAL_MS = MAX_LAYER_REFRESH_INTERVAL_SECONDS * 1_000;

export type LayerRefreshIntervalValidation =
  | { ok: true; seconds: number; intervalMs: number }
  | { ok: false; reason: "invalid" | "out-of-range" };

/**
 * Validate a user-entered refresh interval in whole seconds against the
 * supported `[MIN_LAYER_REFRESH_INTERVAL_SECONDS, MAX_LAYER_REFRESH_INTERVAL_SECONDS]` range.
 *
 * @param seconds - Candidate interval in seconds.
 * @returns Normalized seconds/milliseconds when valid, or a failure reason.
 */
export function validateLayerRefreshIntervalSeconds(
  seconds: number,
): LayerRefreshIntervalValidation {
  if (!Number.isFinite(seconds) || !Number.isInteger(seconds)) {
    return { ok: false, reason: "invalid" };
  }
  if (
    seconds < MIN_LAYER_REFRESH_INTERVAL_SECONDS ||
    seconds > MAX_LAYER_REFRESH_INTERVAL_SECONDS
  ) {
    return { ok: false, reason: "out-of-range" };
  }
  return { ok: true, seconds, intervalMs: seconds * 1_000 };
}

/**
 * Clamp a persisted or programmatic refresh interval in milliseconds into the
 * valid `[MIN_LAYER_REFRESH_INTERVAL_MS, MAX_LAYER_REFRESH_INTERVAL_MS]` range,
 * returning `0` when disabled or non-finite.
 *
 * @param intervalMs - Candidate interval in milliseconds.
 * @returns Clamped positive interval in milliseconds, or `0` when disabled.
 */
export function clampLayerRefreshIntervalMs(intervalMs: number): number {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return 0;
  return Math.min(
    MAX_LAYER_REFRESH_INTERVAL_MS,
    Math.max(MIN_LAYER_REFRESH_INTERVAL_MS, Math.round(intervalMs)),
  );
}

/**
 * Validate and normalize a persisted {@link LayerConnection} record on project load.
 * Malformed connection entries are dropped, out-of-range finite intervals are
 * clamped into the supported bounds, and non-finite or non-positive intervals
 * fall back to `null` (manual refresh only).
 *
 * @param raw - Unknown value read from a project file or store patch.
 * @param fallbackLayerId - Owning layer's id, used when `raw.layerId` is missing.
 * @returns A normalized connection record, or `undefined` when `raw` is not an object.
 */
export function normalizeLayerConnection(
  raw: unknown,
  fallbackLayerId: string,
): LayerConnection | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  const rawLayerId =
    typeof candidate.layerId === "string" && candidate.layerId.trim()
      ? candidate.layerId.trim()
      : fallbackLayerId;

  let interval: number | null = null;
  if (
    typeof candidate.interval === "number" &&
    Number.isFinite(candidate.interval) &&
    candidate.interval > 0
  ) {
    // Clamp in seconds before multiplying to milliseconds so huge finite values
    // (e.g. 1e308) clamp to the maximum bound instead of overflowing to Infinity.
    const clampedSeconds = Math.min(candidate.interval, MAX_LAYER_REFRESH_INTERVAL_SECONDS);
    interval = clampLayerRefreshIntervalMs(clampedSeconds * 1_000) / 1_000;
  }

  const lastSyncedAt =
    typeof candidate.lastSyncedAt === "string" && candidate.lastSyncedAt.trim()
      ? candidate.lastSyncedAt
      : null;
  const lastError =
    typeof candidate.lastError === "string" && candidate.lastError.trim()
      ? candidate.lastError
      : null;
  const onFailure = candidate.onFailure === "clear" ? "clear" : "keep-last";

  return {
    layerId: rawLayerId,
    interval,
    lastSyncedAt,
    lastError,
    onFailure,
  };
}

/**
 * Normalize a stored `metadata.sourceReloadRevision` value into a safe
 * non-negative integer (`0..=Number.MAX_SAFE_INTEGER`). Out-of-range or
 * non-integer values normalize to `0`.
 */
export function normalizeSourceReloadRevision(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/**
 * Compute the next reload revision from a stored revision value, wrapping from
 * `Number.MAX_SAFE_INTEGER` back to `1` so increments never saturate.
 */
export function nextSourceReloadRevision(value: unknown): number {
  const current = normalizeSourceReloadRevision(value);
  return current >= Number.MAX_SAFE_INTEGER ? 1 : current + 1;
}
