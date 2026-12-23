/**
 * The upstream control does not expose a fetch hook. Its clipped-COPC export
 * calls `usalidar.io` with the page's global fetch, which is subject to WebKit
 * CORS in the Tauri app (the rejection is the unhelpful `Load failed`). Route
 * HTTPS requests to `usalidar.io` (and `*.usalidar.io`) through the host's
 * CORS-exempt desktop transport; other hosts and unrelated app requests keep
 * their original fetch implementation. Routed requests use the native client's
 * shared app-session cookie jar, not the webview's per-origin cookies, and
 * `init.credentials` does not apply to them.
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
      if (url.protocol === "https:") hostname = url.hostname;
    } catch {
      // Let the original fetch report malformed inputs with its normal error.
    }
    const isUsgsLidarService =
      hostname !== null && (hostname === "usalidar.io" || hostname.endsWith(".usalidar.io"));
    return (isUsgsLidarService ? nativeFetch : browserFetch)(input, init);
  };
}

/** Install the service-only native route and return an ownership-safe restore. */
export function installUsgsLidarServiceFetch(
  nativeFetch: typeof globalThis.fetch | undefined,
): () => void {
  if (!nativeFetch) return () => {};
  const previous = globalThis.fetch;
  let active = true;
  const routed = createUsgsLidarServiceFetch(previous, (input, init) =>
    (active ? nativeFetch : previous)(input, init),
  );
  globalThis.fetch = routed;
  return () => {
    active = false;
    // Do not overwrite a fetch wrapper another subsystem installed later.
    if (globalThis.fetch === routed) globalThis.fetch = previous;
  };
}
