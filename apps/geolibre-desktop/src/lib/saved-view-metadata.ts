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
 * Attaches a server-reported saved view reference to a layer's declared
 * capabilities while keeping server capability restrictions strictly in
 * `layer.savedView.capabilities`.
 *
 * Keeping server flags separate from user-declared `layer.capabilities` ensures
 * refreshed server permissions take effect immediately while independent user
 * capability declarations remain preserved.
 */
export function mergeSavedViewCapabilities(
  existing: LayerCapabilities | undefined,
  summary: PostgisSavedViewSummary | undefined | null,
): LayerCapabilities | undefined {
  if (!summary || !summary.name) {
    return existing;
  }
  return {
    ...(existing ?? {}),
    view: summary.name,
  };
}
