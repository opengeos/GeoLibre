/**
 * What the composite tiles and the Sentinel-2 Explorer both need to know about a
 * scene's files: where they are hosted and the display range of each band.
 *
 * Kept apart from `sentinel2-explorer-data.ts` because the composite protocol is
 * registered at startup, and that module would bring its Parquet reader along.
 */

/**
 * The buckets Earth Search keeps Sentinel-2 L2A COGs in: Collection 1 and the
 * original collection. A scene directory anywhere else is refused, so a
 * crafted project or tile URL cannot point the reader at another host.
 */
export const S2_SCENE_HOSTS: ReadonlySet<string> = new Set([
  "e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com",
  "sentinel-cogs.s3.us-west-2.amazonaws.com",
]);

/**
 * The BOA offset a scene's reflectance DN carry: 1000 from processing
 * baseline 04.00 (January 2022) on, else 0 (also when the baseline is unknown).
 *
 * @param baseline - The scene's processing baseline, e.g. `"05.11"`.
 * @returns 1000 or 0.
 */
export function baselineOffset(baseline: string | null): number {
  return baseline && /^\d\d\.\d\d$/.test(baseline) && baseline >= "04.00" ? 1000 : 0;
}

/**
 * The display range of a single band, in stored DN. Reflectance is DN/10000,
 * plus a BOA offset of 1000 from processing baseline 04.00 (January 2022) on.
 *
 * @param band - Band key.
 * @param baseline - The scene's processing baseline, when known.
 * @returns `[min, max]` for the contrast stretch.
 */
export function bandRescale(band: string, baseline: string | null): [number, number] {
  if (band === "CLD_20m" || band === "SNW_20m") return [0, 100];
  // tab20 has 20 entries, so 0..19 gives each class value its own color.
  if (band === "SCL") return [0, 19];
  if (band === "AOT") return [0, 1000];
  if (band === "WVP") return [0, 6000];
  const offset = baselineOffset(baseline);
  // Visible land sits below ~0.3 reflectance; vegetation reaches ~0.5 in the
  // red edge and NIR, and ~0.4 in SWIR 1.
  const top = /^B0[5-8]$|^B8A$/.test(band)
    ? 6000
    : band === "B11"
      ? 5000
      : band === "B12"
        ? 4000
        : 3000;
  return [offset, offset + top];
}
