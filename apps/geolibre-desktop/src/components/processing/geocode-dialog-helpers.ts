/** Pure utilities for the batch Geocode Addresses dialog. */

export interface ParsedCsv {
  fileName: string;
  fields: string[];
  rows: Record<string, string>[];
}

/** Resolve a layer name from a CSV file name, dropping the extension. */
export function layerNameFromFile(fileName: string): string {
  const leaf = fileName.split(/[\\/]/).pop() ?? fileName;
  const base = leaf.replace(/\.[^.]+$/, "");
  return `${base || "addresses"} (geocoded)`;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
