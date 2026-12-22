/**
 * The upstream control does not expose a fetch hook. Its clipped-COPC export
 * calls USA LiDAR with the page's global fetch, which is subject to WebKit CORS
 * in the Tauri app (the rejection is the unhelpful `Load failed`). Route only
 * that service through the host's CORS-exempt desktop transport; searches,
 * COPC/EPT range reads, and every unrelated app request keep their original
 * fetch implementation.
 */
export function createUsgsLidarServiceFetch(
  browserFetch: typeof globalThis.fetch,
  nativeFetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return (input, init) => {
    const value = input instanceof Request ? input.url : input.toString();
    let hostname: string | null = null;
    try {
      const url = new URL(value, typeof location === "undefined" ? undefined : location.href);
      if (url.protocol === "https:") hostname = url.hostname.toLowerCase();
    } catch {
      // Let the original fetch report malformed inputs with its normal error.
    }
    const isUsgsLidarService =
      hostname === "usalidar.io" || hostname?.endsWith(".usalidar.io") === true;
    return (isUsgsLidarService ? nativeFetch : browserFetch)(input, init);
  };
}

/** Install the service-only native route and return an ownership-safe restore. */
export function installUsgsLidarServiceFetch(
  nativeFetch: typeof globalThis.fetch | undefined,
): () => void {
  if (!nativeFetch) return () => {};
  const previous = globalThis.fetch;
  const routed = createUsgsLidarServiceFetch(previous, nativeFetch);
  globalThis.fetch = routed;
  return () => {
    // Do not overwrite a fetch wrapper another subsystem installed later.
    if (globalThis.fetch === routed) globalThis.fetch = previous;
  };
}
