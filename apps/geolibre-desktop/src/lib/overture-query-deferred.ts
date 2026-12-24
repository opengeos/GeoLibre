import type { GeoLibreAppAPI } from "@geolibre/plugins";

type OvertureQuery = NonNullable<GeoLibreAppAPI["queryOvertureFeatures"]>;
type OvertureQueryModule = { queryOvertureFeatures: OvertureQuery };

/**
 * Wraps the Overture query module so it is imported per call, never up front.
 *
 * The import is not memoized here, so a call made after a failed load tries
 * again instead of repeating the first failure.
 *
 * @param load - Imports the module. It can resolve to `undefined`: Vite's
 *   preload wrapper does that when the stale-chunk recovery cancels the error.
 * @returns A query function that rejects when the module cannot be loaded. The
 *   caller handles that like the query's own bbox and network errors, so
 *   nothing is shown to the user here.
 */
export function createDeferredOvertureQuery(
  load: () => Promise<OvertureQueryModule | undefined>,
): OvertureQuery {
  return async (query) => {
    const module = await load();
    if (!module) throw new Error("The Overture query module failed to load");
    return module.queryOvertureFeatures(query);
  };
}

/**
 * The host's `queryOvertureFeatures`, which loads Overture's PMTiles query
 * stack only when a caller first requests features, so it stays off the
 * first view.
 */
export const queryOvertureFeaturesDeferred = createDeferredOvertureQuery(
  () => import("@geolibre/plugins/overture-query"),
);
