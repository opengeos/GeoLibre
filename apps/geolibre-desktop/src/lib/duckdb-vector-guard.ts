/**
 * Large-dataset guard for the DuckDB vector ingestion path.
 *
 * Kept in its own module — free of the DuckDB-WASM `?url` imports that
 * `duckdb-vector-loader.ts` carries — so the threshold, types, and decision
 * logic can be imported by the eagerly-loaded UI shell and unit-tested under
 * `node --test` without pulling the WASM engine into the bundle/test.
 */

import {
  DUCKDB_VECTOR_FEATURE_WARN_COUNT,
  DUCKDB_VECTOR_ROUTE_BYTES,
  type CrsTransformMetadataRecord,
} from "@geolibre/core";

// Both thresholds live in `@geolibre/core` so the desktop loaders here and the
// Add Vector Layer panel (`@geolibre/plugins`) switch strategy at the same
// numbers; re-exported so callers keep importing them from the guard module.
export { DUCKDB_VECTOR_FEATURE_WARN_COUNT, DUCKDB_VECTOR_ROUTE_BYTES };

/** Outcome returned by {@link DuckDbVectorLoadOptions.onCrsTransform}. */
export interface CrsTransformGuardResult {
  proceed: boolean;
  record?: CrsTransformMetadataRecord | null;
}

/** Details passed to {@link DuckDbVectorLoadOptions.onLargeDataset}. */
export interface LargeVectorDataset {
  /** The file/layer name shown to the user. */
  name: string;
  /** Total feature (row) count DuckDB reported for the source. */
  featureCount: number;
}

export interface DuckDbVectorLoadOptions {
  /**
   * Invoked when the source's feature count is at least
   * {@link DUCKDB_VECTOR_FEATURE_WARN_COUNT}, before the expensive GeoJSON
   * materialization. Return `false` (or a promise resolving to `false`) to
   * abort the load — the loader then throws {@link VectorLoadCancelledError},
   * which callers can catch to skip the file. When this callback is omitted,
   * large datasets load without prompting; this preserves the non-interactive
   * behaviour relied on by KMZ sub-loads and tests, and keeps the load
   * single-pass (the extra `COUNT(*)` is only run when a guard is attached).
   */
  onLargeDataset?: (dataset: LargeVectorDataset) => boolean | Promise<boolean>;
  /**
   * Invoked once a non-WGS84 source CRS is identified, before transforming or
   * placing the layer (issue #4169). Returning `{ proceed: false }` aborts the
   * load with {@link VectorLoadCancelledError}; returning `{ proceed: true, record }`
   * continues and attaches `record` to the loaded layer's metadata.
   */
  onCrsTransform?: (
    sourceCrs: string,
    context: { name: string },
  ) => CrsTransformGuardResult | Promise<CrsTransformGuardResult>;
  /**
   * Read a specific OGR layer from a multi-layer source (e.g. a CAD DWG with
   * several layers) by passing its name to `ST_Read(..., layer=...)`. When
   * omitted, `ST_Read` reads the first layer, matching its default. Ignored for
   * Parquet sources, which have no layer concept.
   *
   * Note: this selects which geometry is read, not which layer's CRS is
   * discovered — `readSourceCrs` always inspects the first layer. Callers that
   * need a non-first layer's CRS must supply {@link overrideSourceCrs}.
   */
  layer?: string;
  /**
   * Treat the source geometry as this CRS (an `AUTHORITY:CODE` string such as
   * `EPSG:26915`) and reproject it to WGS84, overriding any CRS read from the
   * file. Used for formats that carry no CRS metadata of their own (CAD
   * DXF/DWG), where the user supplies the coordinate system. A blank value
   * falls back to the file's own CRS.
   */
  overrideSourceCrs?: string;
  /**
   * Skip the KML/KMZ `<Model>` (COLLADA→GLB) conversion, returning only the
   * vector features. Set by callers that discard models anyway — e.g. re-reading
   * a referenced (not embedded) local layer's features on project reopen — so
   * they don't pay for the expensive conversion (or a remote-mesh fetch) they
   * never use.
   */
  skipModels?: boolean;
}

/**
 * Thrown by {@link loadDuckDbVectorFile} when the user declines to load a file
 * whose feature count exceeds {@link DUCKDB_VECTOR_FEATURE_WARN_COUNT}. Callers
 * iterating over several dropped files catch this to skip the declined file
 * without aborting the rest of the batch.
 */
export class VectorLoadCancelledError extends Error {
  constructor(message = "Vector load cancelled by the user.") {
    super(message);
    this.name = "VectorLoadCancelledError";
  }
}

/**
 * Run the large-dataset guard: when `featureCount` meets the warn threshold and
 * a callback is supplied, ask whether to proceed and throw
 * {@link VectorLoadCancelledError} if the user declines. A no-op below the
 * threshold or when no callback is attached. Pure (no DuckDB) so the guard
 * logic can be unit-tested directly.
 */
export async function confirmLargeDataset(
  dataset: LargeVectorDataset,
  onLargeDataset: DuckDbVectorLoadOptions["onLargeDataset"],
): Promise<void> {
  if (!onLargeDataset) return;
  if (dataset.featureCount < DUCKDB_VECTOR_FEATURE_WARN_COUNT) return;
  const proceed = await onLargeDataset(dataset);
  if (!proceed) throw new VectorLoadCancelledError();
}

/**
 * Run the CRS transform guard: when a source CRS and `onCrsTransform` callback
 * are supplied, evaluate/prompt before transforming and throw
 * {@link VectorLoadCancelledError} if the user cancels. Returns the operation
 * details record to retain on the layer, if any.
 */
export async function confirmCrsTransformGuard(
  sourceCrs: string | null | undefined,
  name: string,
  onCrsTransform: DuckDbVectorLoadOptions["onCrsTransform"],
): Promise<CrsTransformMetadataRecord | undefined> {
  if (!onCrsTransform || !sourceCrs || !sourceCrs.trim()) return undefined;
  const outcome = await onCrsTransform(sourceCrs, { name });
  if (!outcome.proceed) throw new VectorLoadCancelledError("CRS transformation cancelled by user.");
  return outcome.record ?? undefined;
}

/**
 * Whether a file of this size should skip the in-memory JavaScript readers and
 * stream through DuckDB instead. An unknown size (undefined) reads as "small",
 * so a failed `stat` leaves the existing behaviour untouched rather than
 * diverting every file to DuckDB on a metadata hiccup.
 *
 * @see DUCKDB_VECTOR_ROUTE_BYTES
 */
export function shouldRouteToDuckDb(sizeBytes: number | undefined): boolean {
  return sizeBytes !== undefined && sizeBytes >= DUCKDB_VECTOR_ROUTE_BYTES;
}
