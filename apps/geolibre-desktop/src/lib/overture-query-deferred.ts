import type { GeoLibreAppAPI } from "@geolibre/plugins";

/**
 * The host's `queryOvertureFeatures`, which loads Overture's PMTiles query
 * stack only when a caller first requests features, so it stays off the
 * first view.
 */
export const queryOvertureFeaturesDeferred: NonNullable<
  GeoLibreAppAPI["queryOvertureFeatures"]
> = async (query) => {
  const { queryOvertureFeatures } = await import("@geolibre/plugins/overture-query");
  return queryOvertureFeatures(query);
};
