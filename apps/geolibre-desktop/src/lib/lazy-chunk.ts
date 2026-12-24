/**
 * Wraps a dynamic import so it runs on first use and is shared from then on.
 *
 * Only a successful load is kept, so a call made after a failed one (offline, or
 * a chunk deleted by a redeploy) asks for the chunk again.
 *
 * @param name - What is being loaded, for the error message.
 * @param load - Imports the module. It can resolve to `undefined`: Vite's
 *   preload wrapper does that when the stale-chunk recovery cancels the error.
 * @returns A function that resolves to the module, or rejects when it cannot be
 *   loaded.
 */
export function lazyChunk<T>(name: string, load: () => Promise<T | undefined>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= load()
      .then((module) => {
        if (!module) throw new Error(`${name} failed to load`);
        return module;
      })
      .catch((error: unknown) => {
        pending = null;
        throw error;
      });
    return pending;
  };
}
