/** Helpers shared by the vector readers (archives, DuckDB, collections). */

import { unzipBounded, type BoundedUnzipOptions } from "../bounded-unzip";
import type { FeatureCollection } from "geojson";
import type { DuckDbVectorLoadOptions } from "../duckdb-vector-guard";
import type { DuckDbVectorFile } from "../duckdb-vector-loader";

export function assertFeatureCollection(value: unknown): FeatureCollection {
  if (
    value &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "FeatureCollection" &&
    Array.isArray((value as { features?: unknown }).features)
  ) {
    return value as FeatureCollection;
  }
  throw new Error("The selected file did not produce a GeoJSON FeatureCollection.");
}

export function mergeFeatureCollections(collections: FeatureCollection[]): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: collections.flatMap((collection) => collection.features),
  };
}

/**
 * Unpack a vector archive (such as KMZ or zipped Shapefile) with bounded entry
 * count (default 16,384), per-entry size (default 256 MB), and cumulative
 * decompressed size (default 512 MB) caps to guard against zip bombs.
 */
export function unzipArchive(
  data: ArrayBuffer | Uint8Array,
  options?: BoundedUnzipOptions,
): Promise<Record<string, Uint8Array>> {
  return unzipBounded(data, options);
}

export function toDuckDbVectorData(data: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(data);
}

export async function loadDuckDbVector(file: DuckDbVectorFile, options?: DuckDbVectorLoadOptions) {
  const { loadDuckDbVectorFile } = await import("../duckdb-vector-loader");
  return loadDuckDbVectorFile(file, options);
}

export async function loadDuckDbVectorWithDataset(
  file: DuckDbVectorFile,
  options?: DuckDbVectorLoadOptions,
) {
  const { loadDuckDbVectorFileWithDataset } = await import("../duckdb-vector-loader");
  return loadDuckDbVectorFileWithDataset(file, options);
}

/**
 * Whether an error is the {@link VectorLoadCancelledError} thrown when the user
 * declines a large-file load. Matched by `name` rather than `instanceof` so the
 * heavy `duckdb-vector-loader` module (and its DuckDB-WASM imports) stays a
 * lazy dynamic import instead of being pulled into this module's chunk.
 */
export function isVectorLoadCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "VectorLoadCancelledError";
}
