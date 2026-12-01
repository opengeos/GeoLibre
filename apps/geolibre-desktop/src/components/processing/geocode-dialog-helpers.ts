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

/** A cancellable delay that rejects with an AbortError when the signal fires. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort);
  });
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
