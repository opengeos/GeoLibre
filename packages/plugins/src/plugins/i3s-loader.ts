// The I3SLoader from @loaders.gl/i3s, which the ArcGIS I3S overlay
// (arcgis-i3s-tiles.ts) draws scene layers with. It is imported the first time
// an I3S layer is rendered, since it pulls in a fair amount of parsing code.
// The tests load their scenes with it too: `@loaders.gl/i3s` is installed under
// this package, not at the repo root they resolve from.

let i3sLoaderPromise: Promise<unknown> | null = null;

/** Lazily import the I3SLoader from @loaders.gl/i3s. */
export function loadI3sLoader(): Promise<unknown> {
  // Clear the cache on failure so a transient chunk-load error (flaky network,
  // stale CDN after a deploy, ad blocker) doesn't permanently break the feature
  // — the next add/restore can retry instead of awaiting a rejected promise.
  i3sLoaderPromise ??= import("@loaders.gl/i3s")
    .then((m) => m.I3SLoader)
    .catch((error) => {
      i3sLoaderPromise = null;
      throw error;
    });
  return i3sLoaderPromise;
}
