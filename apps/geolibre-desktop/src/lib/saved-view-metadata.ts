import type { LayerCapabilities, SavedViewMetadata } from "@geolibre/core";
import type { PostgisSavedViewSummary } from "@geolibre/processing";

/**
 * Maps a sidecar `/postgis/read` or `/postgis/views` saved view summary onto
 * the core {@link SavedViewMetadata} shape stored on a layer for honest UI
 * reporting.
 */
export function mapServerSavedViewMetadata(
  summary: PostgisSavedViewSummary | undefined | null,
): SavedViewMetadata | undefined {
  if (!summary || !summary.name) {
    return undefined;
  }
  return {
    name: summary.name,
    ...(summary.label ? { label: summary.label } : {}),
    ...(summary.description ? { description: summary.description } : {}),
    filterSummary: summary.filter_summary,
    hasAttributeFilter: summary.has_attribute_filter,
    hasSpatialFilter: summary.has_spatial_filter,
    ownFeaturesOnly: summary.own_features_only,
    ownFeaturesExempt: summary.own_features_exempt,
    ...(summary.creator_column ? { creatorColumn: summary.creator_column } : {}),
    ...(summary.fields ? { fields: [...summary.fields] } : {}),
    ...(summary.capabilities ? { capabilities: { ...summary.capabilities } } : {}),
    enforcedServerSide: true,
  };
}

/**
 * Merges a server-reported saved view reference and capability restrictions
 * onto a layer's declared capabilities without widening any false flags.
 */
export function mergeSavedViewCapabilities(
  existing: LayerCapabilities | undefined,
  summary: PostgisSavedViewSummary | undefined | null,
): LayerCapabilities | undefined {
  if (!summary || !summary.name) {
    return existing;
  }
  const merged: LayerCapabilities = {
    ...(existing ?? {}),
    view: summary.name,
  };
  if (summary.capabilities) {
    for (const key of ["query", "create", "update", "delete", "export"] as const) {
      const serverVal = summary.capabilities[key];
      if (serverVal === false) {
        merged[key] = false;
      } else if (serverVal === true && merged[key] === undefined) {
        merged[key] = true;
      }
    }
  }
  return merged;
}
