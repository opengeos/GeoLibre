import { LocalizedError } from "@geolibre/plugins/localized-error";

/** The server refused to let a raster be read, as opposed to the raster being unreadable. */
export class RasterAccessDeniedError extends LocalizedError {
  constructor(
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(
      "rasterSubset.errorAccessDenied",
      "The server refused access to this raster (HTTP {{status}}). It may be private, or its access may have expired.",
      { status },
      options,
    );
    this.name = "RasterAccessDeniedError";
  }
}

/** Azure answers 409 for a container that does not permit public access. */
const DENIED_STATUSES = new Set([401, 403, 409]);

/** Whether an HTTP status means the server refused access. */
export function isAccessDeniedStatus(status: number): boolean {
  return DENIED_STATUSES.has(status);
}

/**
 * Turn the COG extractor's failure into an access error when that is what it was.
 *
 * The extractor reports every non-206 answer as missing range support and only
 * carries the status in its message, so the status is read back from there.
 *
 * @param error - The value `extractCogSubset` rejected with.
 * @returns A {@link RasterAccessDeniedError}, or the original error.
 */
export function describeCogReadError(error: unknown): unknown {
  const match = error instanceof Error ? /expected 206, got (\d{3})/.exec(error.message) : null;
  const status = match ? Number(match[1]) : 0;
  return isAccessDeniedStatus(status)
    ? new RasterAccessDeniedError(status, { cause: error })
    : error;
}
